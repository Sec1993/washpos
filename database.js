const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const bcrypt = require('bcryptjs');
const cloudSync = require('./cloudSync');

const dbDir = path.join(__dirname, 'data');
if (!require('fs').existsSync(dbDir)) require('fs').mkdirSync(dbDir, { recursive: true });
const dbPath = path.resolve(dbDir, 'pos.db');
const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error connecting to database:', err);
    } else {
        console.log('Connected to SQLite database.');
        db.run("PRAGMA busy_timeout = 5000;");
    }
});

// Intercept db.run untuk otomatis upload pos.db ke Supabase jika ada modifikasi data (write)
const originalDbRun = db.run.bind(db);
let activeTransactionDepth = 0;
let txMutex = Promise.resolve();

function triggerScheduleUploadOutsideTx() {
    if (activeTransactionDepth === 0) {
        cloudSync.scheduleUpload();
    }
}

db.run = function(sql, ...args) {
    const isWrite = typeof sql === 'string' && /^\s*(INSERT|UPDATE|DELETE|REPLACE|ALTER|DROP)\b/i.test(sql);
    let newArgs = [...args];
    if (newArgs.length > 0 && typeof newArgs[newArgs.length - 1] === 'function') {
        const originalCb = newArgs[newArgs.length - 1];
        newArgs[newArgs.length - 1] = function(err, ...cbArgs) {
            if (!err && isWrite) {
                triggerScheduleUploadOutsideTx();
            }
            return originalCb.apply(this, [err, ...cbArgs]);
        };
        return originalDbRun(sql, ...newArgs);
    } else if (isWrite) {
        while (newArgs.length > 0 && newArgs[newArgs.length - 1] === undefined) {
            newArgs.pop();
        }
        return originalDbRun(sql, ...newArgs, function(err) {
            if (err) {
                console.error('[DB Write Error]', err.message, '| SQL:', String(sql).slice(0, 120));
            } else {
                triggerScheduleUploadOutsideTx();
            }
        });
    }
    return originalDbRun(sql, ...newArgs);
};

function dbRunRaw(sql, params = []) {
    return new Promise((resolve, reject) => {
        originalDbRun(sql, params, function(err) {
            if (err) return reject(err);
            resolve({ lastID: this ? this.lastID : null, changes: this ? this.changes : 0 });
        });
    });
}

function dbGetRaw(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            if (err) return reject(err);
            resolve(row);
        });
    });
}

function dbAllRaw(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) return reject(err);
            resolve(rows || []);
        });
    });
}

/**
 * Jalankan beberapa operasi tulis secara berurutan dalam satu transaksi SQLite atomik
 * yang dimutex di memori agar tidak saling menyela atau meninggalkan jurnal setengah jadi.
 */
function queueTransaction(execute) {
    const queued = txMutex.then(execute, execute);
    txMutex = queued.catch(() => {});
    return queued;
}

// Satu koneksi SQLite dapat melihat INSERT miliknya sebelum COMMIT.
// Pembacaan untuk konfirmasi ulang harus menunggu transaksi penulis selesai.
db.readCommitted = workFn => queueTransaction(() => workFn({ get: dbGetRaw, all: dbAllRaw }));

db.runTransaction = function(workFn) {
    const execute = async () => {
        activeTransactionDepth += 1;
        let begun = false;
        let committed = false;
        try {
            await dbRunRaw('BEGIN IMMEDIATE');
            begun = true;
            const tx = {
                _isTx: true,
                run: (sql, params = []) => dbRunRaw(sql, params),
                get: (sql, params = []) => dbGetRaw(sql, params),
                all: (sql, params = []) => dbAllRaw(sql, params)
            };
            const result = await workFn(tx);
            await dbRunRaw('COMMIT');
            committed = true;
            return result;
        } catch (err) {
            if (begun) {
                try {
                    await dbRunRaw('ROLLBACK');
                } catch (rbErr) {
                    console.error('[DB Rollback Error]', rbErr.message);
                }
            }
            throw err;
        } finally {
            activeTransactionDepth = Math.max(0, activeTransactionDepth - 1);
            if (committed && activeTransactionDepth === 0) {
                cloudSync.scheduleUpload();
            }
        }
    };
    return queueTransaction(execute);
};

db.serialize(() => {
    // 1. Users table
    db.run(`CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE,
        password TEXT,
        role TEXT
    )`);

    // 2. Services / Menu table (Phase2: kategori tanpa Lainnya)
    db.run(`CREATE TABLE IF NOT EXISTS services (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE,
        price REAL,
        category TEXT DEFAULT 'Motor Kecil',
        isActive INTEGER DEFAULT 1,
        commission REAL DEFAULT 0,
        is_addon INTEGER DEFAULT 0
    )`);

    // 3. Workers table (Pencuci & Admin)
    db.run(`CREATE TABLE IF NOT EXISTS workers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE,
        join_date TEXT,
        daily_salary REAL DEFAULT 0,
        phone TEXT,
        role TEXT DEFAULT 'Pencuci',
        bonus_rajin REAL DEFAULT 150000,
        bonus_enabled INTEGER DEFAULT 0,
        off_day TEXT DEFAULT ''
    )`);
    db.run(`ALTER TABLE workers ADD COLUMN join_date TEXT`, (err) => {});
    db.run(`ALTER TABLE workers ADD COLUMN daily_salary REAL DEFAULT 0`, (err) => {});
    db.run(`ALTER TABLE workers ADD COLUMN phone TEXT`, (err) => {});
    db.run(`ALTER TABLE workers ADD COLUMN role TEXT DEFAULT 'Pencuci'`, (err) => {});
    db.run(`UPDATE workers SET role = 'Pencuci' WHERE role IS NULL OR role = ''`);
    db.run(`ALTER TABLE workers ADD COLUMN bonus_rajin REAL DEFAULT 150000`, (err) => {});
    db.run(`UPDATE workers SET bonus_rajin = 150000 WHERE bonus_rajin IS NULL`);
    db.run(`ALTER TABLE workers ADD COLUMN bonus_enabled INTEGER DEFAULT 0`, (err) => {});
    db.run(`UPDATE workers SET bonus_enabled = 0 WHERE bonus_enabled IS NULL`);
    db.run(`ALTER TABLE workers ADD COLUMN off_day TEXT DEFAULT ''`, (err) => {});
    db.run(`UPDATE workers SET off_day = '' WHERE off_day IS NULL`);

    // Pekerjaan terbuka belum memiliki penjualan, jurnal, voucher, atau komisi.
    // Simpan status akhir agar kiriman ulang tidak membuka pekerjaan yang sudah ditutup.
    db.run(`CREATE TABLE IF NOT EXISTS wash_orders (
        id TEXT PRIMARY KEY NOT NULL,
        details TEXT NOT NULL,
        opened_by TEXT NOT NULL,
        opened_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','cancelled','void')),
        sale_id INTEGER UNIQUE,
        closed_by TEXT,
        closed_at DATETIME
    )`);
    db.run("CREATE INDEX IF NOT EXISTS idx_wash_open ON wash_orders(status, opened_at)");
    // 4. Sales table
    db.run(`CREATE TABLE IF NOT EXISTS sales (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_name TEXT,
        license_plate TEXT,
        motor_name TEXT DEFAULT '',
        service_name TEXT,
        price REAL,
        worker_name TEXT,
        admin_name TEXT,
        date DATETIME DEFAULT CURRENT_TIMESTAMP,
        phone TEXT,
        akun_kas TEXT,
        photo TEXT,
        commission REAL DEFAULT 0,
        discount REAL DEFAULT 0,
        promo_name TEXT,
        promo_photo TEXT,
        voucher_number INTEGER,
        voucher_photo TEXT,
        client_tx_id TEXT
    )`, () => {
        db.run("ALTER TABLE sales ADD COLUMN motor_name TEXT DEFAULT ''", (e) => {
            if (!e) console.log("Added motor_name column to sales");
        });
        db.run("ALTER TABLE sales ADD COLUMN phone TEXT", (e) => {
            if (!e) console.log("Added phone column to sales");
        });
        db.run("ALTER TABLE sales ADD COLUMN akun_kas TEXT", (e) => {
            if (!e) console.log("Added akun_kas column to sales");
        });
        db.run("ALTER TABLE sales ADD COLUMN photo TEXT", (e) => {
            if (!e) console.log("Added photo column to sales");
        });
        db.run("ALTER TABLE sales ADD COLUMN commission REAL DEFAULT 0", (e) => {
            if (!e) console.log("Added commission column to sales");
            db.run(`UPDATE sales SET commission = CASE 
                WHEN service_name LIKE '%Coating Motor%' THEN 25000
                WHEN service_name LIKE '%Cuci Helm Premium%' THEN 10000
                WHEN service_name LIKE '%Cuci Motor Besar%' THEN 9000
                WHEN service_name LIKE '%Cuci Motor Sedang%' THEN 7000
                WHEN service_name LIKE '%Cuci Motor Kecil%' THEN 5000
                ELSE ROUND(price * 0.3)
            END WHERE commission IS NULL`);
        });
        db.run("ALTER TABLE sales ADD COLUMN discount REAL DEFAULT 0", (e) => {
            if (!e) console.log("Added discount column to sales");
        });
        db.run("ALTER TABLE sales ADD COLUMN promo_name TEXT", (e) => {
            if (!e) console.log("Added promo_name column to sales");
        });
        db.run("ALTER TABLE sales ADD COLUMN promo_photo TEXT", (e) => {
            if (!e) console.log("Added promo_photo column to sales");
        });
        db.run("ALTER TABLE sales ADD COLUMN voucher_number INTEGER", (e) => {
            if (!e) console.log("Added voucher_number column to sales");
        });
        db.run("ALTER TABLE sales ADD COLUMN voucher_photo TEXT", (e) => {
            if (!e) console.log("Added voucher_photo column to sales");
        });
        db.run("ALTER TABLE sales ADD COLUMN client_tx_id TEXT", (e) => {
            if (!e) console.log("Added client_tx_id column to sales");
            db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_client_tx_id ON sales(client_tx_id) WHERE client_tx_id IS NOT NULL");
        });
    });

    // 5. Expenses table (tambah photo_nota)
    db.run(`CREATE TABLE IF NOT EXISTS expenses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT,
        amount REAL,
        description TEXT,
        photo TEXT,
        date DATETIME DEFAULT CURRENT_TIMESTAMP,
        admin_name TEXT
    )`);

    // 6. Inventory table (stok gudang + target pemakaian per motor + pelacakan unit aktif)
    db.run(`CREATE TABLE IF NOT EXISTS inventory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE,
        unit TEXT,
        stock REAL DEFAULT 0,
        min_stock REAL DEFAULT 5,
        category TEXT DEFAULT 'Bahan Habis Pakai',
        target_motors INTEGER DEFAULT 0,
        active_qty REAL DEFAULT 0,
        active_started_at DATETIME
    )`);

    // 6b. Stock History (mutasi masuk/keluar + alasan & posisi motor saat mutasi)
    db.run(`CREATE TABLE IF NOT EXISTS stock_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        inventory_id INTEGER,
        item_name TEXT,
        type TEXT,
        quantity REAL,
        stock_before REAL,
        stock_after REAL,
        admin_name TEXT,
        date DATETIME DEFAULT CURRENT_TIMESTAMP,
        reason TEXT,
        motors_at_event INTEGER,
        holder_name TEXT,
        FOREIGN KEY(inventory_id) REFERENCES inventory(id) ON DELETE SET NULL
    )`);

    // 6b2. Pegangan Alat Aktif Per Pencuci / Outlet (Mendukung pembagian Andika vs Asai vs Outlet)
    db.run(`CREATE TABLE IF NOT EXISTS inventory_active_assignments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        inventory_id INTEGER NOT NULL,
        holder_name TEXT NOT NULL DEFAULT 'Outlet (Umum)',
        quantity REAL DEFAULT 1,
        started_at DATETIME NOT NULL,
        notes TEXT,
        assigned_by TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(inventory_id) REFERENCES inventory(id) ON DELETE CASCADE
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_active_assign_inv ON inventory_active_assignments(inventory_id, holder_name)`);

    // 6c. Riwayat Siklus Pemakaian Perlengkapan/Peralatan vs Jumlah Motor (Kalibrasi & Deteksi Boros)
    db.run(`CREATE TABLE IF NOT EXISTS inventory_usage_cycles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        inventory_id INTEGER NOT NULL,
        item_name TEXT,
        holder_name TEXT DEFAULT 'Outlet (Umum)',
        quantity REAL DEFAULT 1,
        started_at DATETIME NOT NULL,
        ended_at DATETIME NOT NULL,
        motors_used INTEGER DEFAULT 0,
        motors_per_unit REAL DEFAULT 0,
        target_expected INTEGER DEFAULT 0,
        status TEXT,
        reason TEXT,
        notes TEXT,
        recorded_by TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(inventory_id) REFERENCES inventory(id) ON DELETE CASCADE
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_usage_cycles_inv ON inventory_usage_cycles(inventory_id, ended_at)`);

    // Jeda mengikuti satu pegangan. Setelah penggantian, simpan di siklus lama
    // karena ID pegangan bisa digunakan kembali untuk unit pengganti.
    db.run(`CREATE TABLE IF NOT EXISTS inventory_usage_pauses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        assignment_id INTEGER NOT NULL,
        cycle_id INTEGER,
        paused_at TEXT NOT NULL,
        resumed_at TEXT CHECK(resumed_at IS NULL OR resumed_at >= paused_at),
        paused_by TEXT NOT NULL,
        resumed_by TEXT,
        note TEXT NOT NULL DEFAULT '',
        corrected_by TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_pause_open ON inventory_usage_pauses(assignment_id)
        WHERE resumed_at IS NULL AND cycle_id IS NULL`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_pause_period ON inventory_usage_pauses(assignment_id, cycle_id, paused_at)`);
    db.run(`CREATE TRIGGER IF NOT EXISTS delete_assignment_pauses AFTER DELETE ON inventory_active_assignments
        BEGIN DELETE FROM inventory_usage_pauses WHERE assignment_id = OLD.id AND cycle_id IS NULL; END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS delete_cycle_pauses AFTER DELETE ON inventory_usage_cycles
        BEGIN DELETE FROM inventory_usage_pauses WHERE cycle_id = OLD.id; END`);

    // Stok bekas tetap memakai ID pegangan yang sama sampai siklus berakhir.
    db.run(`CREATE TABLE IF NOT EXISTS inventory_handoffs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        assignment_id INTEGER NOT NULL,
        cycle_id INTEGER,
        action TEXT NOT NULL CHECK(action IN ('store','transfer','discard')),
        from_holder TEXT NOT NULL,
        to_holder TEXT,
        stopped_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        motors_used INTEGER NOT NULL,
        recorded_by TEXT NOT NULL
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_handoff_assignment ON inventory_handoffs(assignment_id,cycle_id,id)`);
    db.run(`CREATE TRIGGER IF NOT EXISTS delete_assignment_handoffs AFTER DELETE ON inventory_active_assignments
        BEGIN DELETE FROM inventory_handoffs WHERE assignment_id = OLD.id AND cycle_id IS NULL; END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS delete_cycle_handoffs AFTER DELETE ON inventory_usage_cycles
        BEGIN DELETE FROM inventory_handoffs WHERE cycle_id = OLD.id; END`);

    // 7. Journals (Accounting) table — immutable (hardening 7.4)
    db.run(`CREATE TABLE IF NOT EXISTS journals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date DATETIME DEFAULT CURRENT_TIMESTAMP,
        description TEXT,
        debit REAL DEFAULT 0,
        credit REAL DEFAULT 0,
        account_type TEXT
    )`);
    // Hardening: cegah DELETE/UPDATE jurnal (hanya boleh INSERT + reversal)
    db.run(`CREATE TRIGGER IF NOT EXISTS no_delete_journal BEFORE DELETE ON journals BEGIN SELECT RAISE(ABORT, 'Jurnal tidak boleh dihapus - gunakan reversal'); END;`);
    db.run(`CREATE TRIGGER IF NOT EXISTS no_update_journal BEFORE UPDATE ON journals BEGIN SELECT RAISE(ABORT, 'Jurnal tidak boleh diupdate - gunakan reversal'); END;`);

    // 8. Expense Categories table (Phase2)
    db.run(`CREATE TABLE IF NOT EXISTS expense_categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE
    )`);

    // 9. Attendance (Absen) table — foto + lokasi + jam + status bebas denda telat
    db.run(`CREATE TABLE IF NOT EXISTS attendance (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        username TEXT,
        worker_name TEXT,
        date TEXT,
        time TEXT,
        datetime DATETIME,
        type TEXT,
        photo TEXT,
        latitude REAL,
        longitude REAL,
        address TEXT,
        late_fine_waived INTEGER DEFAULT 0,
        late_fine_note TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    db.run(`ALTER TABLE attendance ADD COLUMN worker_name TEXT`, (err) => {});
    db.run(`ALTER TABLE attendance ADD COLUMN late_fine_waived INTEGER DEFAULT 0`, (err) => {});
    db.run(`ALTER TABLE attendance ADD COLUMN late_fine_note TEXT`, (err) => {});

    // 10. Akun Kas/Bank/QRIS (Owner kelola)
    db.run(`CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE,
        type TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    // 10b. Voucher Diskon Rp25.000 — nomor 1 s/d 100 (sekali pakai)
    db.run(`CREATE TABLE IF NOT EXISTS vouchers (
        number INTEGER PRIMARY KEY,
        is_used INTEGER DEFAULT 0,
        sale_id INTEGER,
        used_at DATETIME,
        photo TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_vouchers_used ON vouchers(is_used)`);
    db.run(`WITH RECURSIVE seq(n) AS (
        SELECT 1
        UNION ALL
        SELECT n + 1 FROM seq WHERE n < 100
    )
    INSERT OR IGNORE INTO vouchers (number) SELECT n FROM seq`);

    // 11. Settings table (Key-Value general store)
    db.run(`CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT
    )`, () => {
        // Seed default shop profile settings
        const defaultSettings = [
            ['shop_name', 'Prime Motowash'],
            ['shop_slogan', ''],
            ['shop_address', ''],
            ['shop_phone', ''],
            ['receipt_footer', 'Terima kasih atas kunjungan Anda'],
            ['receipt_feedback', 'Jika ada saran dan kritik silahkan hubungi 082187777080'],
            ['receipt_number_format', 'daily'],
            ['receipt_show_logo', '1'],
            ['receipt_show_qr', '1'],
            ['shop_logo', '/img/logo.png'],
            ['full_attendance_bonus', '150000'],
            ['full_attendance_bonus_enabled', '0'],
            ['admin_content_commission', '10000'],
            ['voucher_commission', '4000'],
            ['late_fine_enabled', '1'],
            ['late_fine_start_date', '2026-12-01'],
            ['work_start_time', '07:30'],
            ['late_grace_time', '07:35'],
            ['late_fine_step_minutes', '5'],
            ['late_fine_amount', '2000'],
            ['outlet_latitude', '-5.149285'],
            ['outlet_longitude', '119.429529'],
            ['outlet_radius_meters', '100'],
            ['outlet_address', 'Jalan Monginsidi Baru, Green City, Rappocini, Makassar']
        ];
        defaultSettings.forEach(([k, v]) => {
            db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`, [k, v]);
        });
        // Pastikan slogan 'Professional Motor & Car Wash' dibersihkan jika masih tersimpan
        db.run("UPDATE settings SET value = '' WHERE key = 'shop_slogan' AND (value = 'Professional Motor & Car Wash' OR value LIKE '%Professional Motor%')");
    });

    // Migration: foto nota pengeluaran
    db.run(`ALTER TABLE expenses ADD COLUMN photo TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column')) {
            // ignore
        }
    });
    // Migration: kolom stok & batas pemakaian per motor
    db.run(`ALTER TABLE inventory ADD COLUMN min_stock REAL DEFAULT 5`, (err) => {});
    db.run(`ALTER TABLE inventory ADD COLUMN category TEXT DEFAULT 'Bahan Habis Pakai'`, (err) => {
        db.run(`UPDATE inventory SET category = 'Bahan Habis Pakai' WHERE category IS NULL OR category = ''`);
    });
    db.run(`ALTER TABLE inventory ADD COLUMN target_motors INTEGER DEFAULT 0`, (err) => {
        db.run(`UPDATE inventory SET target_motors = 0 WHERE target_motors IS NULL`);
    });
    db.run(`ALTER TABLE inventory ADD COLUMN active_qty REAL DEFAULT 0`, (err) => {
        db.run(`UPDATE inventory SET active_qty = 0 WHERE active_qty IS NULL`);
    });
    db.run(`ALTER TABLE inventory ADD COLUMN active_started_at DATETIME`, (err) => {});
    db.run(`ALTER TABLE stock_history ADD COLUMN reason TEXT`, (err) => {});
    db.run(`ALTER TABLE stock_history ADD COLUMN motors_at_event INTEGER`, (err) => {});
    db.run(`ALTER TABLE stock_history ADD COLUMN holder_name TEXT`, (err) => {});
    db.run(`ALTER TABLE inventory_usage_cycles ADD COLUMN holder_name TEXT DEFAULT 'Outlet (Umum)'`, (err) => {
        db.run(`UPDATE inventory_usage_cycles SET holder_name = 'Outlet (Umum)' WHERE holder_name IS NULL OR holder_name = ''`);
    });
    // Backfill active_qty lama ke inventory_active_assignments jika belum dimigrasi
    db.run(`
        INSERT INTO inventory_active_assignments (inventory_id, holder_name, quantity, started_at, assigned_by)
        SELECT id, 'Outlet (Umum)', active_qty, active_started_at, 'migrasi'
        FROM inventory
        WHERE active_qty > 0 AND active_started_at IS NOT NULL
          AND id NOT IN (SELECT DISTINCT inventory_id FROM inventory_active_assignments)
    `);
    // Migration: tambah kolom category & isActive jika DB lama (ignore error jika sudah ada)
    db.run(`ALTER TABLE services ADD COLUMN category TEXT DEFAULT 'Motor Kecil'`, (err) => {
        if (err && !err.message.includes('duplicate column')) {
            // ignore
        }
    });
    db.run(`ALTER TABLE services ADD COLUMN isActive INTEGER DEFAULT 1`, (err) => {
        if (err && !err.message.includes('duplicate column')) {
            // ignore
        }
    });
    db.run(`ALTER TABLE services ADD COLUMN commission REAL DEFAULT 0`, (err) => {
        // Backfill default commissions for services only if commission column was newly added (NULL)
        db.run("UPDATE services SET commission=5000 WHERE name='Cuci Motor Kecil' AND commission IS NULL");
        db.run("UPDATE services SET commission=7000 WHERE name='Cuci Motor Sedang' AND commission IS NULL");
        db.run("UPDATE services SET commission=9000 WHERE name='Cuci Motor Besar' AND commission IS NULL");
        db.run("UPDATE services SET commission=3000 WHERE name='Poles Helm' AND commission IS NULL");
        db.run("UPDATE services SET commission=10000 WHERE name='Cuci Helm Premium' AND commission IS NULL");
        db.run("UPDATE services SET commission=25000 WHERE name='Coating Motor' AND commission IS NULL");
        db.run("UPDATE services SET commission=ROUND(price * 0.3) WHERE commission IS NULL");
    });
    db.run(`ALTER TABLE services ADD COLUMN is_addon INTEGER DEFAULT 0`, (err) => {
        if (!err) {
            db.run(`UPDATE services SET is_addon = CASE
                WHEN LOWER(name) LIKE '%poles%' OR LOWER(name) LIKE '%coating%' OR LOWER(name) LIKE '%helm%'
                  OR LOWER(name) LIKE '%wax%' OR LOWER(name) LIKE '%jamur%' OR LOWER(name) LIKE '%vakum%'
                  OR LOWER(name) LIKE '%salon%' OR LOWER(name) LIKE '%tambahan%'
                THEN 1 ELSE 0 END`);
        }
    });

    // 12. Payroll Records (Riwayat Slip & Pembayaran Gaji Karyawan)
    db.run(`CREATE TABLE IF NOT EXISTS payroll_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        worker_name TEXT,
        period_month TEXT,
        period_from TEXT,
        period_to TEXT,
        days_present INTEGER DEFAULT 0,
        daily_rate REAL DEFAULT 0,
        total_daily_salary REAL DEFAULT 0,
        total_motor INTEGER DEFAULT 0,
        total_commission REAL DEFAULT 0,
        bonus REAL DEFAULT 0,
        kasbon REAL DEFAULT 0,
        late_count INTEGER DEFAULT 0,
        late_minutes INTEGER DEFAULT 0,
        late_fine REAL DEFAULT 0,
        total_paid REAL DEFAULT 0,
        status TEXT DEFAULT 'paid',
        paid_at DATETIME,
        paid_by TEXT,
        akun_kas TEXT,
        expense_id INTEGER,
        notes TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    db.run(`ALTER TABLE payroll_records ADD COLUMN late_count INTEGER DEFAULT 0`, (err) => {});
    db.run(`ALTER TABLE payroll_records ADD COLUMN late_minutes INTEGER DEFAULT 0`, (err) => {});
    db.run(`ALTER TABLE payroll_records ADD COLUMN late_fine REAL DEFAULT 0`, (err) => {});

    // 13. Rincian Komisi Pencuci Per Motor / Layanan (Mendukung Multi-Worker dalam 1 Nota)
    db.run(`CREATE TABLE IF NOT EXISTS sale_commissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sale_id INTEGER NOT NULL,
        motor_index INTEGER DEFAULT 1,
        license_plate TEXT,
        motor_name TEXT DEFAULT '',
        service_name TEXT,
        worker_name TEXT NOT NULL,
        commission REAL DEFAULT 0,
        price REAL DEFAULT 0,
        date DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    db.run(`ALTER TABLE sale_commissions ADD COLUMN motor_name TEXT DEFAULT ''`, (err) => {});
    db.run(`CREATE INDEX IF NOT EXISTS idx_sale_comm_sale ON sale_commissions(sale_id)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_sale_comm_worker ON sale_commissions(worker_name)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_sale_comm_date ON sale_commissions(date)`);

    // 14. Komisi Upload Konten Admin (Rp 10.000/konten, diinput oleh Owner)
    db.run(`CREATE TABLE IF NOT EXISTS content_commissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        worker_name TEXT NOT NULL,
        date TEXT NOT NULL,
        content_count INTEGER DEFAULT 1,
        rate REAL DEFAULT 10000,
        total_commission REAL DEFAULT 0,
        title TEXT,
        created_by TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_content_comm_worker_date ON content_commissions(worker_name, date)`);

    // Migrasi Backfill: Pastikan transaksi lama di sales tercatat di sale_commissions
    db.run(`
        INSERT INTO sale_commissions (sale_id, motor_index, license_plate, service_name, worker_name, commission, price, date)
        SELECT s.id, 1, s.license_plate, s.service_name, s.worker_name, COALESCE(s.commission, 0), COALESCE(s.price, 0), s.date
        FROM sales s
        WHERE s.id NOT IN (SELECT DISTINCT sale_id FROM sale_commissions) AND s.worker_name IS NOT NULL AND s.worker_name != ''
    `);

    // Hari kerja terakhir (inklusif, WITA). NULL berarti aktif.
    db.run("ALTER TABLE workers ADD COLUMN resigned_on TEXT", err => {
        if (err && !err.message.includes('duplicate column name')) throw err;
        // Koreksi awal yang disetujui owner. Hanya saat kolom pertama kali ditambahkan
        // di Render. Jangan terapkan lagi setelah perubahan status di Master.
        if (err || !process.env.RENDER_GIT_COMMIT) return;
        db.run(`UPDATE workers SET resigned_on = '2026-12-23'
            WHERE id = 11 AND resigned_on IS NULL AND EXISTS (
                SELECT 1 FROM payroll_records p JOIN expenses e ON e.id = p.expense_id
                WHERE p.id = 4 AND p.expense_id = 6 AND p.worker_name = workers.name
                AND p.period_from = '2026-12-01' AND p.period_to = '2026-12-23'
                AND p.status = 'paid' AND e.amount = p.total_paid
            ) AND NOT EXISTS (
                SELECT 1 FROM (
                    SELECT date(date) AS day, COALESCE(NULLIF(TRIM(worker_name),''),username) AS person FROM attendance
                    UNION ALL SELECT date(date,'+8 hours'),worker_name FROM sale_commissions
                    UNION ALL SELECT date(date),worker_name FROM content_commissions
                ) WHERE LOWER(TRIM(person)) = LOWER(TRIM(workers.name)) AND day > '2026-12-23'
            )`, err => { if (err) throw err; });
    });

    // Seed default owner account if no users exist
    db.get("SELECT COUNT(*) as count FROM users", (err, row) => {
        if (row && row.count === 0) {
            const salt = bcrypt.genSaltSync(10);
            const ownerHash = bcrypt.hashSync('owner123', salt);
            const adminHash = bcrypt.hashSync('admin123', salt);
            const karyawanHash = bcrypt.hashSync('karyawan123', salt);
            
            const stmt = db.prepare("INSERT INTO users (username, password, role) VALUES (?, ?, ?)");
            stmt.run('owner', ownerHash, 'owner');
            stmt.run('admin', adminHash, 'admin');
            stmt.run('karyawan', karyawanHash, 'karyawan');
            stmt.finalize();
            console.log('Default accounts created: owner, admin, karyawan');
        }
    });

    // Seed default services (Prime Motowash standar harga)
    db.get("SELECT COUNT(*) as count FROM services", (err, row) => {
        if (row && row.count === 0) {
            const stmt = db.prepare("INSERT INTO services (name, price, category, isActive, commission) VALUES (?, ?, ?, 1, ?)");
            stmt.run('Cuci Motor Kecil', 25000, 'Motor Kecil', 2000);
            stmt.run('Cuci Motor Sedang', 30000, 'Motor Sedang', 2000);
            stmt.run('Cuci Motor Besar', 35000, 'Motor Besar', 3000);
            stmt.run('Poles Helm', 10000, 'Motor Kecil', 3000);
            stmt.finalize();
        } else {
            // Migrasi: Lainnya -> Motor Kecil (hapus kategori Lainnya)
            db.run("UPDATE services SET category='Motor Kecil' WHERE category='Lainnya' OR category IS NULL OR category=''");
        }
    });

    // Seed default expense categories
    db.get("SELECT COUNT(*) as count FROM expense_categories", (err, row) => {
        if (row && row.count === 0) {
            const stmt = db.prepare("INSERT INTO expense_categories (name) VALUES (?)");
            stmt.run('Sabun');
            stmt.run('Peralatan');
            stmt.run('Perlengkapan');
            stmt.run('Listrik/Air');
            stmt.run('Gaji');
            stmt.run('Lainnya');
            stmt.finalize();
        }
    });

    // Seed default workers & admin
    db.get("SELECT COUNT(*) as count FROM workers", (err, row) => {
        if (row && row.count === 0) {
            const stmt = db.prepare("INSERT INTO workers (name, role, daily_salary) VALUES (?, ?, ?)");
            stmt.run('Budi', 'Pencuci', 0);
            stmt.run('Agus', 'Pencuci', 0);
            stmt.run('Admin', 'Admin', 0);
            stmt.finalize();
        }
    });

    // Seed akun default Kas Kecil/Besar/QRIS/Bank
    db.get("SELECT COUNT(*) as count FROM accounts", (err, row) => {
        if (row && row.count === 0) {
            const stmt = db.prepare("INSERT INTO accounts (name, type) VALUES (?, ?)");
            stmt.run('Kas Kecil', 'Kas');
            stmt.run('Kas Besar', 'Kas');
            stmt.run('QRIS', 'QRIS');
            stmt.run('Bank penampungan', 'Bank');
            stmt.finalize();
            console.log('Default akun Kas Kecil/Besar/QRIS/Bank seeded');
        } else {
            db.run("INSERT OR IGNORE INTO accounts (name, type) VALUES ('QRIS', 'QRIS')");
            db.run("INSERT OR IGNORE INTO accounts (name, type) VALUES ('Bank penampungan', 'Bank')");
        }
    });
});

module.exports = db;
