process.env.TZ = 'Asia/Makassar';
const express = require('express');
const session = require('express-session');
// Waktu WITA (+8)
function getWitaTime() { return new Date(new Date().getTime() + 8 * 3600 * 1000); }
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const db = require('./database');
const cloudSync = require('./cloudSync');
const orders = require('./washOrders')(db, cloudSync);
const { plateKey, plateKeys, customerStats } = require('./customers');
const { cashHistory, QRIS_JOURNALS } = require('./cashHistory');
const { OUTLET, usageHolder, cycleStatusFor, countMotors, applyInventoryRelease,
    changeUsagePause, archiveUsagePauses, readAssignments, countAssignment,
    requireCurrentAssignment, checkHolder, existingAssignment, handoffEquipment } = require('./inventoryUsage');
const { normalizeOffDay, getDateWeekdayName, evaluateLateFineForAttendance, checkEndDate, payrollReport, paySalary } = require('./payroll');
const readRows = require('node:util').promisify(db.all.bind(db));
const telegram = require('./telegram');

const app = express();
const PORT = process.env.PORT || 3000;

// Voucher Diskon Rp25.000 (nomor 1-100, sekali pakai)
const VOUCHER_DISCOUNT = 25000;
const VOUCHER_MAX_NUMBER = 100;
const VOUCHER_COMMISSION = 4000; // Komisi flat per layanan untuk transaksi voucher
const DISCOUNT_ACCOUNT = 'Diskon Penjualan';

const expressLayouts = require('express-ejs-layouts');
const { escapeXML: escapeHtml } = require('ejs');

// Setup Middleware
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// Anti-cache header agar browser kasir/admin selalu memuat tampilan terbaru (tidak tertahan cache lama)
app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/uploads')) {
        res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
    }
    next();
});

const uploadStaticDir = path.join(__dirname, 'data', 'uploads');
app.use('/uploads', express.static(uploadStaticDir));
app.use(express.static(path.join(__dirname, 'public')));
app.use(expressLayouts);
app.set('layout', 'layout');
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Session config — allow cross-site via tunnel (https) & http local
app.set('trust proxy', 1);
app.use(session({
    secret: process.env.SESSION_SECRET || 'pos_cuci_motor_secret',
    resave: false,
    saveUninitialized: true,
    cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: 'auto', // otomatis secure di HTTPS (Render/tunnel), fleksibel di HTTP lokal
        maxAge: 24*60*60*1000
    }
}));

// Request Logger Middleware (aktif di atas sebelum route)
app.use((req, res, next) => {
    if (!req.path.startsWith('/uploads') && !req.path.startsWith('/favicon') && !req.path.startsWith('/img')) {
        console.log(`[REQ] ${req.method} ${req.url} - IP: ${req.ip}`);
    }
    next();
});

// Proteksi brute-force login
const loginAttempts = {}; // ip -> { count, blockedUntil }
function loginRateLimiter(req, res, next) {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const now = Date.now();
    const record = loginAttempts[ip];
    if (record && record.blockedUntil && now < record.blockedUntil) {
        const remainingSec = Math.ceil((record.blockedUntil - now) / 1000);
        return res.status(429).render('login', {
            error: `Terlalu banyak percobaan login gagal. Silakan tunggu ${remainingSec} detik lagi.`
        });
    }
    next();
}

// Track karyawan login aktif
const activeLogins = {}; // sessionID -> {id, username, role, loginTime, lastSeen, ip}

// Auth Middleware
function requireLogin(req, res, next) {
    if (req.session.user) {
        // update lastSeen
        if (activeLogins[req.sessionID]) activeLogins[req.sessionID].lastSeen = new Date().toISOString();
        else if (req.session.loginTime) {
            // restore jika restart
            activeLogins[req.sessionID] = { id: req.session.user.id, username: req.session.user.username, role: req.session.user.role, loginTime: req.session.loginTime, lastSeen: new Date().toISOString(), ip: req.ip };
        }
        next();
    } else {
        res.redirect('/login');
    }
}

function requireOwner(req, res, next) {
    if (!req.session.user) return res.redirect('/login');
    if (activeLogins[req.sessionID]) activeLogins[req.sessionID].lastSeen = new Date().toISOString();
    if (req.session.user.role === 'owner') {
        next();
    } else {
        res.status(403).send('Akses ditolak. Halaman ini khusus Owner.');
    }
}

function requireAdminOrOwner(req, res, next) {
    if (req.get('X-WashPOS-Queue') === '1' &&
        (!req.session.user || String(req.session.user.id) !== req.get('X-WashPOS-User'))) {
        return res.status(401).json({ error: 'Masuk kembali dengan akun kasir yang sama untuk melanjutkan.' });
    }
    if (!req.session.user) return res.redirect('/login');
    if (activeLogins[req.sessionID]) activeLogins[req.sessionID].lastSeen = new Date().toISOString();
    if (req.session.user.role === 'owner' || req.session.user.role === 'admin') {
        next();
    } else {
        // Khusus role karyawan: dialihkan hanya ke menu absen
        res.redirect('/absen');
    }
}

// Helper: parse Rupiah (terima "15.000", "15,000", "Rp 15.000", "15000", atau 0)
function parseRupiah(val) {
    if (val === 0 || val === '0') return 0;
    if (!val) return NaN;
    const digits = String(val).replace(/[^0-9]/g, '');
    return digits ? parseInt(digits, 10) : NaN;
}
function isValidName(name, min=2) {
    return typeof name === 'string' && name.trim().length >= min && name.trim().length <= 50;
}
function isValidPlat(plat){
    return typeof plat === 'string' && /^[A-Z0-9 .,/&-]{2,150}$/i.test(plat.trim());
}

// Multer setup untuk upload foto nota pengeluaran & bukti pembayaran QRIS
const uploadDir = path.join(__dirname, 'data', 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        let prefix = 'nota_';
        if (file.fieldname === 'promo_photo' || file.fieldname === 'promo_photo_fallback') {
            prefix = 'grab_';
        } else if (file.fieldname === 'voucher_photo' || file.fieldname === 'voucher_photo_fallback') {
            prefix = 'voucher_';
        } else if (file.fieldname === 'photo' || file.fieldname === 'payment_proof' || (req.originalUrl && req.originalUrl.includes('/sales'))) {
            prefix = 'qris_';
        }
        const name = prefix + Date.now() + '_' + Math.round(Math.random()*1e6) + ext;
        cb(null, name);
    }
});
const upload = multer({
    storage,
    limits: { fileSize: 4 * 1024 * 1024 }, // max 4MB
    fileFilter: (req, file, cb) => {
        const allowed = ['.jpg','.jpeg','.png','.webp','.gif'];
        const ext = path.extname(file.originalname).toLowerCase();
        if (allowed.includes(ext)) cb(null, true);
        else cb(new Error('Hanya file gambar (jpg, png, webp) yang diperbolehkan'));
    }
});

// Supabase Cloud Storage Client (Penyimpanan Foto Cloud Otomatis via REST API)
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://qhclkhpymihmlbmecpdv.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFoY2xraHB5bWlobWxibWVjcGR2Iiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc5MTg3MDI1NSwiZXhwIjoyMTA3NDQ2MjU1fQ.57ug7wMvZuMORmZ2eVvk_2q5SFF8UPZNpQTQD0wqIFU';
const SUPABASE_BUCKET = 'washpos-photos';

async function uploadToSupabase(filePath, remoteFileName, mimeType) {
    try {
        if (!fs.existsSync(filePath)) return null;
        const fileBuffer = fs.readFileSync(filePath);
        const endpoint = `${SUPABASE_URL}/storage/v1/object/${SUPABASE_BUCKET}/${remoteFileName}`;
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
                'apikey': SUPABASE_SERVICE_KEY,
                'Content-Type': mimeType || 'image/jpeg',
                'x-upsert': 'true'
            },
            body: fileBuffer,
            signal: AbortSignal.timeout(20000)
        });

        if (!res.ok) {
            const errText = await res.text();
            console.error('Supabase upload error:', errText);
            return null;
        }

        const publicUrl = `${SUPABASE_URL}/storage/v1/object/public/${SUPABASE_BUCKET}/${remoteFileName}`;
        // Hapus file lokal setelah berhasil upload agar storage server Railway tetap bersih
        try { fs.unlinkSync(filePath); } catch (e) {}
        console.log('Foto berhasil terupload ke Supabase Storage:', publicUrl);
        return publicUrl;
    } catch (err) {
        console.error('Gagal mengupload ke Supabase Storage:', err);
        return null;
    }
}

// Hapus file foto di Supabase Storage berdasarkan URL publiknya (dipakai saat transaksi dihapus)
async function deleteFromSupabaseByUrl(publicUrl) {
    try {
        if (!publicUrl || !SUPABASE_URL || !SUPABASE_SERVICE_KEY) return;
        const marker = `/storage/v1/object/public/${SUPABASE_BUCKET}/`;
        const idx = String(publicUrl).indexOf(marker);
        if (idx < 0) return;
        const remotePath = String(publicUrl).slice(idx + marker.length);
        if (!remotePath) return;
        const endpoint = `${SUPABASE_URL}/storage/v1/object/${SUPABASE_BUCKET}/${remotePath}`;
        const res = await fetch(endpoint, {
            method: 'DELETE',
            headers: {
                'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
                'apikey': SUPABASE_SERVICE_KEY
            }
        });
        if (!res.ok) {
            console.warn('[Supabase delete] gagal hapus', remotePath, res.status, await res.text());
        } else {
            console.log('[Supabase delete] foto dihapus:', remotePath);
        }
    } catch (err) {
        console.warn('[Supabase delete] error:', err.message);
    }
}

// Healthcheck untuk Railway
app.get('/health', (req, res) => res.status(200).send('OK'));

// Cached Shop Settings (Header, Footer, Logo, Slogan, Outlet Geofence)
const cachedShopSettings = {
    shop_name: 'Prime Motowash',
    shop_slogan: '',
    shop_address: '',
    shop_phone: '',
    receipt_footer: 'Terima kasih atas kunjungan Anda',
    receipt_feedback: 'Jika ada saran dan kritik silahkan hubungi 082187777080',
    receipt_number_format: 'daily',
    receipt_show_logo: '1',
    receipt_show_qr: '1',
    shop_logo: '/img/logo.png',
    outlet_latitude: '-5.149285',
    outlet_longitude: '119.429529',
    outlet_radius_meters: '100',
    outlet_address: 'Jalan Monginsidi Baru, Green City, Rappocini, Makassar',
    voucher_commission: String(VOUCHER_COMMISSION)
};

// Helper: Hitung Jarak GPS Akurat Menggunakan Formula Haversine (dalam satuan Meter)
function calculateHaversineDistance(lat1, lon1, lat2, lon2) {
    const R = 6371000; // Radius bumi dalam meter
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
              Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

function parseUtcTimestampMs(dateVal) {
    if (!dateVal) return 0;
    let str = String(dateVal).trim();
    if (!str.includes('Z') && !str.includes('+')) {
        str = str.replace(' ', 'T') + 'Z';
    }
    const ms = new Date(str).getTime();
    return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Hitung saldo akun kas/bank/QRIS secara konsisten (menggabungkan 'Kas' lama ke 'Kas Kecil').
 */
async function getAccountSaldo(dbOrTx, accountName) {
    const queryGet = (dbOrTx && dbOrTx._isTx)
        ? (sql, params) => dbOrTx.get(sql, params)
        : (sql, params) => new Promise((resolve, reject) => dbOrTx.get(sql, params, (e, r) => (e ? reject(e) : resolve(r))));
    if (accountName === 'Kas Kecil') {
        const row = await queryGet("SELECT COALESCE(SUM(debit - credit), 0) AS saldo FROM journals WHERE account_type IN ('Kas Kecil', 'Kas')", []);
        return row ? Number(row.saldo || 0) : 0;
    }
    const row = await queryGet("SELECT COALESCE(SUM(debit - credit), 0) AS saldo FROM journals WHERE account_type = ?", [accountName]);
    return row ? Number(row.saldo || 0) : 0;
}

/**
 * Ambil daftar akun beserta saldo terkini dari jurnal (menggabungkan 'Kas' lama ke 'Kas Kecil').
 */
async function getAccountsWithSaldo(dbOrTx = db, orderSql = 'id ASC') {
    const queryAll = (dbOrTx && dbOrTx._isTx)
        ? (sql, params) => dbOrTx.all(sql, params)
        : (sql, params) => new Promise((resolve, reject) => dbOrTx.all(sql, params, (e, r) => (e ? reject(e) : resolve(r || []))));
    const allowedOrder = orderSql === 'type, name ASC' ? 'type, name ASC' : 'id ASC';
    const [accRows, journalRows] = await Promise.all([
        queryAll(`SELECT * FROM accounts ORDER BY ${allowedOrder}`, []),
        queryAll("SELECT account_type, COALESCE(SUM(debit - credit), 0) AS saldo FROM journals GROUP BY account_type", [])
    ]);
    const saldoMap = {};
    journalRows.forEach(r => { saldoMap[r.account_type] = Number(r.saldo || 0); });
    if (Object.prototype.hasOwnProperty.call(saldoMap, 'Kas')) {
        saldoMap['Kas Kecil'] = (saldoMap['Kas Kecil'] || 0) + saldoMap['Kas'];
        delete saldoMap['Kas'];
    }
    const accounts = accRows.map(a => ({ ...a, saldo: saldoMap[a.name] || 0 }));
    return { accounts, saldoMap };
}

const UNIT_COUNT_SQL = "COALESCE(SUM((LENGTH(license_plate) - LENGTH(REPLACE(license_plate, '/', ''))) + 1), 0)";
const ADDON_SERVICE_RE = /(poles|coating|helm|wax|jamur|vakum|salon|tambahan)/i;
function isMainWashService(name, svcObj = null) {
    if (svcObj && svcObj.is_addon !== undefined && svcObj.is_addon !== null) {
        return Number(svcObj.is_addon) !== 1;
    }
    const n = String(name || '').trim();
    return Boolean(n) && !ADDON_SERVICE_RE.test(n);
}

/**
 * Catat jurnal multi-baris (mis. Penjualan bruto: Kas + Diskon vs Pendapatan) dalam satu transaksi atomik.
 * Validasi debit = kredit agar buku besar selalu balance.
 */
async function recordJournalLines(tx, { date = null, description, lines }) {
    const ts = date || getCurrentUtcSqlTimestamp();
    const totalDebit = lines.reduce((s, l) => s + Number(l.debit || 0), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit || 0), 0);
    if (Math.abs(totalDebit - totalCredit) > 0.005) {
        throw new Error(`Jurnal tidak balance (debit ${totalDebit} vs kredit ${totalCredit})`);
    }
    for (const line of lines) {
        await tx.run(
            "INSERT INTO journals (date, description, debit, credit, account_type) VALUES (?, ?, ?, ?, ?)",
            [ts, description, Number(line.debit || 0), Number(line.credit || 0), line.account]
        );
    }
}

/**
 * Catat pasangan jurnal double-entry (Debit lalu Kredit) secara berurutan di dalam transaksi.
 */
async function recordDoubleEntryJournal(tx, { date = null, description, debitAccount, creditAccount, amount }) {
    return recordJournalLines(tx, {
        date,
        description,
        lines: [
            { account: debitAccount, debit: amount, credit: 0 },
            { account: creditAccount, debit: 0, credit: amount }
        ]
    });
}

// Helper: Format Nomor Nota Kasir (Daily Reset, Date+Seq, or Global ID)
function formatReceiptNumber(sale, dailySeq, format = 'daily') {
    const seq = dailySeq || 1;
    if (format === 'date_seq') {
        const ms = parseUtcTimestampMs(sale.date);
        const dWita = ms ? new Date(ms + 8 * 3600 * 1000) : getWitaTime();
        const yy = String(dWita.getUTCFullYear()).slice(-2);
        const mm = String(dWita.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(dWita.getUTCDate()).padStart(2, '0');
        return `${yy}${mm}${dd}-${String(seq).padStart(3, '0')}`;
    }
    if (format === 'global') {
        return '#' + String(sale.id).padStart(4, '0');
    }
    // Default: daily sequence (reset otomatis setiap hari)
    return '#' + String(seq).padStart(4, '0');
}

function refreshShopSettings() {
    db.all("SELECT key, value FROM settings WHERE key LIKE 'shop_%' OR key LIKE 'receipt_%' OR key LIKE 'outlet_%' OR key = 'voucher_commission'", (err, rows) => {
        if (!err && rows) {
            rows.forEach(r => {
                let val = r.value;
                if (r.key === 'shop_slogan' && (val === 'Professional Motor & Car Wash' || (val && val.includes('Professional Motor')))) {
                    val = '';
                }
                if (r.key === 'receipt_footer' && val) {
                    val = val.replace(/!+$/, '').trim();
                }
                cachedShopSettings[r.key] = val;
            });
        }
    });
}
refreshShopSettings();

// Baca nilai setting angka (Rupiah) langsung dari DB dengan fallback default
function getSettingRupiah(key, fallback) {
    return new Promise(resolve => {
        db.get("SELECT value FROM settings WHERE key = ?", [key], (err, row) => {
            if (err || !row || row.value === null || row.value === undefined || String(row.value).trim() === '') {
                return resolve(fallback);
            }
            const parsed = parseRupiah(row.value);
            resolve((parsed === null || isNaN(parsed)) ? fallback : parsed);
        });
    });
}

// Nilai komisi voucher saat ini (dari setting Master, default Rp4.000)
function getVoucherCommissionCached() {
    const raw = cachedShopSettings.voucher_commission;
    const parsed = parseRupiah(raw);
    return (parsed === null || isNaN(parsed)) ? VOUCHER_COMMISSION : parsed;
}

// Helper parsing tanggal SQLite (UTC) ke Waktu Indonesia Tengah (WITA - Asia/Makassar)
const WITA_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Makassar',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
});
const WITA_MONTH_YEAR_FMT = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Makassar',
    month: 'long',
    year: 'numeric'
});

function getWitaDateStr(date = new Date()) {
    return WITA_DATE_FMT.format(date);
}

function formatWitaDateTime(dateVal, includeSeconds = false) {
    if (!dateVal) return '-';
    let d;
    if (dateVal instanceof Date) {
        d = dateVal;
    } else {
        let str = String(dateVal).trim();
        if (!str.includes('Z') && !str.includes('+')) {
            str = str.replace(' ', 'T') + 'Z';
        }
        d = new Date(str);
    }
    if (isNaN(d.getTime())) return String(dateVal);
    return d.toLocaleString('id-ID', {
        timeZone: 'Asia/Makassar',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        ...(includeSeconds ? { second: '2-digit' } : {})
    });
}

// Pass user + loginTime + shopSettings + formatWitaDate + todayWita to all views
app.use((req, res, next) => {
    res.locals.user = req.session.user;
    res.locals.loginTime = req.session.loginTime || null;
    res.locals.shopSettings = cachedShopSettings;
    res.locals.formatWitaDate = formatWitaDateTime;
    res.locals.todayWita = getWitaDateStr();
    next();
});

// Routes - Auth
// Health check for Railway / Render (no auth required)
app.get('/healthz', (req, res) => {
    res.set('X-WashPOS-Commit', (process.env.RENDER_GIT_COMMIT || 'local').slice(0, 7));
    res.status(200).send('OK');
});

app.get('/login', (req, res) => {
    res.render('login', { error: null });
});

app.post('/login', loginRateLimiter, (req, res) => {
    const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const now = Date.now();

    // Bersihkan catatan loginAttempts kadaluarsa (> 1 jam) agar memori tetap ringan
    Object.keys(loginAttempts).forEach(k => {
        const rec = loginAttempts[k];
        if (rec && (!rec.blockedUntil || now > rec.blockedUntil) && (now - (rec.firstAttempt || 0) > 3600 * 1000)) {
            delete loginAttempts[k];
        }
    });

    if (!username || !password) {
        return res.status(400).render('login', { error: 'Username dan password wajib diisi!' });
    }

    db.get('SELECT * FROM users WHERE username = ?', [username], (err, row) => {
        if (err) { console.error(err); return res.status(500).send('DB error login <a href="/login">Kembali</a>'); }
        if (row && bcrypt.compareSync(password, row.password)) {
            // Berhasil login: hapus rekaman percobaan gagal
            delete loginAttempts[ip];

            req.session.user = { id: row.id, username: row.username, role: row.role };
            req.session.loginTime = new Date().toISOString();
            activeLogins[req.sessionID] = { id: row.id, username: row.username, role: row.role, loginTime: req.session.loginTime, lastSeen: new Date().toISOString(), ip: req.ip, userAgent: req.headers['user-agent']||'' };
            if (row.role === 'owner') {
                res.redirect('/');
            } else if (row.role === 'admin') {
                res.redirect('/sales');
            } else {
                res.redirect('/absen');
            }
        } else {
            // Gagal login: catat upaya gagal
            if (!loginAttempts[ip]) loginAttempts[ip] = { count: 1, firstAttempt: now };
            else loginAttempts[ip].count++;

            if (loginAttempts[ip].count >= 5) {
                loginAttempts[ip].blockedUntil = now + (5 * 60 * 1000); // blokir 5 menit
                loginAttempts[ip].count = 0;
                return res.status(429).render('login', { error: 'Terlalu banyak percobaan login salah (5x). Demi keamanan, akses diblokir selama 5 menit.' });
            }
            res.render('login', { error: 'Username atau password salah!' });
        }
    });
});

app.get('/logout', (req, res) => {
    if (req.sessionID && activeLogins[req.sessionID]) delete activeLogins[req.sessionID];
    req.session.destroy();
    res.redirect('/login');
});

// Lihat karyawan aktif login (Owner only)
app.get('/karyawan-aktif', requireOwner, (req, res) => {
    // bersihkan sesi kadaluarsa >30 menit tidak aktif
    const now=Date.now();
    Object.keys(activeLogins).forEach(sid=>{
        if(now - new Date(activeLogins[sid].lastSeen).getTime() > 30*60*1000) delete activeLogins[sid];
    });
    const list=Object.values(activeLogins).sort((a,b)=> new Date(b.loginTime)-new Date(a.loginTime));
    res.render('karyawan-aktif', { list });
});

app.get('/api/active-logins', requireOwner, (req,res)=>{
    res.json(Object.values(activeLogins));
});

// --- Absen Karyawan dengan Foto + Lokasi + Jam ---
const absenUploadDir = path.join(__dirname, 'data', 'uploads', 'absen');
if (!fs.existsSync(absenUploadDir)) fs.mkdirSync(absenUploadDir, { recursive: true });
const absenStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, absenUploadDir),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
        const name = 'absen_' + Date.now() + '_' + req.session.user.username + ext;
        cb(null, name);
    }
});
const absenUpload = multer({
    storage: absenStorage,
    limits: { fileSize: 4 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowed = ['.jpg','.jpeg','.png','.webp'];
        const ext = path.extname(file.originalname).toLowerCase();
        if (allowed.includes(ext)) cb(null, true);
        else cb(new Error('Hanya foto jpg/png/webp'));
    }
});

// Helper: petakan 1 akun login ke tepat 1 nama karyawan (1 akun = 1 nama)
function resolveLockedWorkerName(user, workers) {
    const uname = String(user && user.username ? user.username : '').trim();
    const lower = uname.toLowerCase();
    const normUser = lower.replace(/[^a-z0-9]/g, '');
    const list = workers || [];
    const exact = list.find(w => w.name && w.name.trim().toLowerCase() === lower);
    if (exact) return exact.name.trim();
    if (normUser) {
        const normalized = list.find(w => w.name && w.name.toLowerCase().replace(/[^a-z0-9]/g, '') === normUser);
        if (normalized) return normalized.name.trim();
    }
    return uname;
}

const WORKER_ATTENDANCE_MATCH_SQL = `(LOWER(TRIM(worker_name)) = LOWER(?) OR ((worker_name IS NULL OR TRIM(worker_name) = '') AND (LOWER(username) = LOWER(?) OR user_id = ?)))`;

app.get('/absen', requireLogin, async (req, res) => {
    const today = getWitaTime().toISOString().slice(0,10);
    const uid = req.session.user.id;
    const username = req.session.user.username;
    const isOwner = req.session.user.role === 'owner' || req.session.user.role === 'admin';
    const outletLat = cachedShopSettings.outlet_latitude || '-5.149285';
    const outletLng = cachedShopSettings.outlet_longitude || '119.429529';
    const outletRadius = parseInt(cachedShopSettings.outlet_radius_meters || '100', 10);
    const outletAddress = cachedShopSettings.outlet_address || 'Jalan Monginsidi Baru, Green City, Rappocini, Makassar';
    const payrollSettings = await getPayrollSettings();

    db.all("SELECT * FROM workers ORDER BY name ASC", (errW, workers) => {
        const wList = workers || [];
        const lockedWorkerName = resolveLockedWorkerName(req.session.user, wList);
        const workerOffMap = {};
        wList.forEach(w => { if (w.name) workerOffMap[w.name.toLowerCase().trim()] = normalizeOffDay(w.off_day); });
        const lockedWorkerOffDay = workerOffMap[lockedWorkerName.toLowerCase().trim()] || '';
        const todayWeekday = getDateWeekdayName(today);

        // Ambil status absen hari ini khusus untuk akun/nama yang login saja (1 akun = 1 nama)
        db.all(
            `SELECT * FROM attendance WHERE date=? AND ${WORKER_ATTENDANCE_MATCH_SQL} ORDER BY time ASC`,
            [today, lockedWorkerName, username, uid],
            (e, todayRowsRaw) => {
                const evalRow = (r) => {
                    const wKey = String(r.worker_name || r.username || '').toLowerCase().trim();
                    return { ...r, lateInfo: evaluateLateFineForAttendance(r, payrollSettings, workerOffMap[wKey] || '') };
                };
                const todayRows = (todayRowsRaw || []).map(evalRow);
                const whereRecent = isOwner ? "" : `WHERE ${WORKER_ATTENDANCE_MATCH_SQL}`;
                const paramsRecent = isOwner ? [] : [lockedWorkerName, username, uid];
                db.all(`SELECT * FROM attendance ${whereRecent} ORDER BY datetime DESC LIMIT 60`, paramsRecent, (e, recentRaw) => {
                    const recent = (recentRaw || []).map(evalRow);
                    res.render('absen', { 
                        todayRows, 
                        recent, 
                        history: recent, 
                        workers: wList, 
                        lockedWorkerName,
                        lockedWorkerOffDay,
                        todayWeekday,
                        isOwner, 
                        today,
                        outletLat,
                        outletLng,
                        outletRadius,
                        outletAddress,
                        lateRules: payrollSettings,
                        lateNotice: req.query.late ? {
                            fine: parseInt(req.query.late, 10) || 0,
                            minutes: parseInt(req.query.late_min || '0', 10) || 0,
                            time: req.query.time || ''
                        } : null
                    });
                });
            }
        );
    });
});

app.post('/absen', requireLogin, absenUpload.single('photo'), async (req, res) => {
    try {
        const { type, latitude, longitude, address, worker_name } = req.body;
        const t = (type==='keluar' ? 'keluar' : 'masuk');
        if (!req.file) return res.status(400).send('Validasi gagal: Foto selfie wajib diambil dari kamera aplikasi. <a href="/absen">Kembali</a>');

        const workers = await readRows("SELECT name, off_day, resigned_on FROM workers");
        const lockedWorkerName = resolveLockedWorkerName(req.session.user, workers);
        const lockedWorkerObj = workers.find(w => (w.name || '').toLowerCase().trim() === lockedWorkerName.toLowerCase().trim());
        const lockedWorkerOffDay = lockedWorkerObj ? normalizeOffDay(lockedWorkerObj.off_day) : '';
        if (lockedWorkerObj?.resigned_on && lockedWorkerObj.resigned_on < getWitaDateStr()) {
            try { fs.unlinkSync(req.file.path); } catch {}
            return res.status(403).send('Karyawan sudah resign. Absen tidak disimpan.');
        }
        if (worker_name && worker_name.trim() && worker_name.trim().toLowerCase() !== lockedWorkerName.toLowerCase()) {
            try { fs.unlinkSync(req.file.path); } catch(e){}
            return res.status(403).send(`Validasi gagal: 1 akun hanya dapat absen untuk 1 nama (${lockedWorkerName}). Untuk mengabsen "${worker_name.trim()}", wajib login menggunakan akunnya masing-masing. <a href="/absen">Kembali</a>`);
        }
        const finalWorker = lockedWorkerName;
        const lat = latitude ? parseFloat(latitude) : null;
        const lng = longitude ? parseFloat(longitude) : null;

        // Verifikasi radius geofence area cuci motor
        const outletLat = parseFloat(cachedShopSettings.outlet_latitude || '-5.149285');
        const outletLng = parseFloat(cachedShopSettings.outlet_longitude || '119.429529');
        const maxRadius = parseInt(cachedShopSettings.outlet_radius_meters || '100', 10);

        if (!isNaN(outletLat) && !isNaN(outletLng) && outletLat !== 0 && outletLng !== 0) {
            if (!lat || !lng || isNaN(lat) || isNaN(lng) || (lat === 0 && lng === 0)) {
                try { fs.unlinkSync(req.file.path); } catch(e){}
                return res.status(400).send('Validasi gagal: Lokasi GPS wajib aktif dan diizinkan pada perangkat Anda untuk absen. <a href="/absen">Kembali</a>');
            }
            const distance = calculateHaversineDistance(lat, lng, outletLat, outletLng);
            if (distance > maxRadius) {
                try { fs.unlinkSync(req.file.path); } catch(e){}
                return res.status(400).send(`Validasi gagal: Anda berada di luar area cuci motor! Jarak Anda saat ini ${Math.round(distance)} meter dari outlet (Batas toleransi maksimal: ${maxRadius} meter). Harap absen saat sudah berada di lokasi outlet cuci motor. <a href="/absen">Kembali</a>`);
            }
        }
        // lokasi opsional — jika tidak ada, tetap simpan dengan 0,0
        const finalLat = lat || 0;
        const finalLng = lng || 0;
        const finalAddr = address || (lat ? `${lat}, ${lng}` : 'Lokasi tidak tersedia');
        const wita = getWitaTime();
        const date = wita.toISOString().slice(0,10);
        const time = wita.toISOString().slice(11,19);
        const datetime = wita.toISOString();
        const uid = req.session.user.id;
        const username = req.session.user.username;

        // Cek status absen hari ini khusus untuk pekerja yang bersangkutan (wajib Masuk sebelum Keluar + cegah double)
        db.all(
            `SELECT * FROM attendance WHERE date=? AND ${WORKER_ATTENDANCE_MATCH_SQL}`,
            [date, finalWorker, username, uid],
            async (e, todayExisting) => {
                const list = todayExisting || [];
                const duplicate = list.find(r => r.type === t);
                if (duplicate) {
                    try { fs.unlinkSync(req.file.path); } catch(e){}
                    return res.status(400).send(`Karyawan "${finalWorker}" sudah absen ${t} hari ini jam ${duplicate.time}. <a href="/absen">Kembali</a>`);
                }
                if (t === 'keluar' && !list.some(r => r.type === 'masuk')) {
                    try { fs.unlinkSync(req.file.path); } catch(e){}
                    return res.status(400).send(`Validasi gagal: Karyawan "${finalWorker}" belum absen Masuk hari ini. Harap absen Masuk terlebih dahulu sebelum absen Keluar. <a href="/absen">Kembali</a>`);
                }
                let photo = '/uploads/absen/' + path.basename(req.file.path);
                const remoteName = 'absen/' + path.basename(req.file.path);
                const cloudUrl = await uploadToSupabase(req.file.path, remoteName, req.file.mimetype);
                if (cloudUrl) photo = cloudUrl;

                db.run("INSERT INTO attendance (user_id, username, worker_name, date, time, datetime, type, photo, latitude, longitude, address) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                    [uid, username, finalWorker, date, time, datetime, t, photo, finalLat, finalLng, finalAddr], async (err)=>{
                        if (err) { 
                            try { fs.unlinkSync(req.file.path); } catch(e){}
                            return res.status(500).send('Gagal simpan absen: '+err.message); 
                        }
                        try { await cloudSync.uploadDbNow(); } catch (e) {}
                        if (t === 'masuk') {
                            const rules = await getPayrollSettings();
                            const lateEval = evaluateLateFineForAttendance({ type: 'masuk', date, time, late_fine_waived: 0 }, rules, lockedWorkerOffDay);
                            if (lateEval.fineAmount > 0) {
                                return res.redirect(`/absen?late=${lateEval.fineAmount}&late_min=${lateEval.lateMinutes}&time=${encodeURIComponent(time)}`);
                            }
                            return res.redirect('/absen?success=' + encodeURIComponent(`Absen masuk "${finalWorker}" berhasil jam ${time}.`));
                        }
                        res.redirect('/absen?success=' + encodeURIComponent(`Absen keluar "${finalWorker}" berhasil jam ${time}.`));
                    });
            }
        );
    } catch (err) {
        if (req.file && req.file.path) { try { fs.unlinkSync(req.file.path); } catch(e){} }
        return res.status(500).send('Terjadi kesalahan saat memproses absensi: ' + err.message + ' <a href="/absen">Kembali</a>');
    }
});

app.post('/absen/hapus', requireOwner, (req, res) => {
    const id = parseInt(req.body.id, 10);
    if (isNaN(id)) return res.redirect('/absen');
    db.run("DELETE FROM attendance WHERE id = ?", [id], async (err) => {
        if (err) return res.status(500).send('Gagal menghapus absen: ' + err.message);
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Absen Hapus] uploadDbNow error:', e.message); }
        res.redirect('/absen?success=' + encodeURIComponent('Data absen berhasil dihapus.'));
    });
});

// Toggle Bebaskan / Aktifkan Denda Terlambat untuk 1 catatan absen (Khusus Owner)
app.post('/absen/toggle-fine', requireOwner, (req, res) => {
    const id = parseInt(req.body.id, 10);
    const waived = req.body.waived === '1' ? 1 : 0;
    const note = req.body.note ? String(req.body.note).trim().slice(0, 100) : null;
    const redirectTo = (req.body.redirect_to && String(req.body.redirect_to).startsWith('/')) ? req.body.redirect_to : '/absen';
    if (isNaN(id)) return res.redirect(redirectTo);

    db.run(
        "UPDATE attendance SET late_fine_waived = ?, late_fine_note = COALESCE(?, late_fine_note) WHERE id = ?",
        [waived, note, id],
        async (err) => {
            if (err) return res.status(500).send('Gagal ubah status denda: ' + err.message);
            try { await cloudSync.uploadDbNow(); } catch (e) {}
            const sep = redirectTo.includes('?') ? '&' : '?';
            res.redirect(`${redirectTo}${sep}success=${encodeURIComponent(waived === 1 ? 'Denda keterlambatan dibebaskan oleh Owner.' : 'Denda keterlambatan diaktifkan kembali.')}`);
        }
    );
});

// Input Absen Susulan / Manual (Khusus Owner untuk koreksi tanggal terlewat)
app.post('/absen/manual', requireOwner, async (req, res) => {
    try {
        const { worker_name, date, mode, time_in, time_out, note, waive_fine } = req.body;
        if (!worker_name || !worker_name.trim()) {
            return res.status(400).send('Validasi gagal: Karyawan wajib dipilih. <a href="/absen">Kembali</a>');
        }
        const cleanDate = (date && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) ? date.trim() : '';
        if (!cleanDate) {
            return res.status(400).send('Validasi gagal: Tanggal tidak valid. <a href="/absen">Kembali</a>');
        }
        const normalizeTime = (t, fallback) => {
            const s = String(t || '').trim();
            if (/^\d{2}:\d{2}:\d{2}$/.test(s)) return s;
            if (/^\d{2}:\d{2}$/.test(s)) return s + ':00';
            return fallback;
        };
        const tIn = normalizeTime(time_in, '07:30:00');
        const tOut = normalizeTime(time_out, '18:00:00');
        const waivedVal = (waive_fine === '1' || waive_fine === 'on' || waive_fine === 'true') ? 1 : 0;
        const typesToInsert = mode === 'masuk_keluar'
            ? [{ type: 'masuk', time: tIn }, { type: 'keluar', time: tOut }]
            : [{ type: (mode === 'keluar' ? 'keluar' : 'masuk'), time: (mode === 'keluar' ? tOut : tIn) }];

        const targetWorker = worker_name.trim();
        if (await pastLastDay(targetWorker, cleanDate)) return res.status(400).send('Tanggal absen melewati hari terakhir kerja.');
        const userRow = await new Promise((resolve) => {
            db.get("SELECT id, username FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1", [targetWorker], (e, r) => resolve(r || null));
        });
        const targetUid = userRow ? userRow.id : req.session.user.id;
        const targetUsername = userRow ? userRow.username : targetWorker.toLowerCase();

        const outletLat = parseFloat(cachedShopSettings.outlet_latitude || '-5.160076') || 0;
        const outletLng = parseFloat(cachedShopSettings.outlet_longitude || '119.422938') || 0;
        const baseAddr = cachedShopSettings.outlet_address || 'Outlet';
        const cleanNote = note ? String(note).trim().slice(0, 80) : 'Input Manual Owner';
        const finalAddr = `[${cleanNote}] ${baseAddr}`;

        const existingRows = await new Promise((resolve) => {
            db.all(`SELECT type FROM attendance WHERE date=? AND ${WORKER_ATTENDANCE_MATCH_SQL}`, [cleanDate, targetWorker, targetUsername, targetUid], (e, rows) => resolve(rows || []));
        });
        const existingTypes = new Set(existingRows.map(r => r.type));

        let insertedCount = 0;
        for (const item of typesToInsert) {
            if (existingTypes.has(item.type)) continue;
            const dtIso = `${cleanDate}T${item.time}.000Z`;
            await new Promise((resolve, reject) => {
                db.run(
                    "INSERT INTO attendance (user_id, username, worker_name, date, time, datetime, type, photo, latitude, longitude, address, late_fine_waived, late_fine_note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    [targetUid, targetUsername, targetWorker, cleanDate, item.time, dtIso, item.type, null, outletLat, outletLng, finalAddr, item.type === 'masuk' ? waivedVal : 0, waivedVal ? cleanNote : null],
                    (err) => err ? reject(err) : resolve()
                );
            });
            insertedCount++;
        }

        if (insertedCount === 0) {
            return res.redirect('/absen?error=' + encodeURIComponent(`Absen ${targetWorker} tanggal ${cleanDate} sudah tercatat sebelumnya.`));
        }
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Absen Manual] uploadDbNow error:', e.message); }
        res.redirect('/absen?success=' + encodeURIComponent(`Berhasil menambahkan absen susulan ${targetWorker} tanggal ${cleanDate}.`));
    } catch (err) {
        res.status(500).send('Gagal menyimpan absen manual: ' + err.message + ' <a href="/absen">Kembali</a>');
    }
});

// Route - Dashboard / Default (Executive Analytics + Low Stock + KPI + Kas)
app.get('/', requireLogin, async (req, res) => {
    if (req.session.user.role === 'owner') {
        try {
            const nowReal = new Date();
            const today = getWitaDateStr(nowReal);
            const firstDay = today.slice(0, 8) + '01';

            // Filter rentang analitik (7 hari, 30 hari, bulan ini, atau semua data)
            const range = req.query.range || '7';
            let dateFilter = '1970-01-01';
            let rangeLabel = 'Semua Data';

            if (range === '7') {
                const d = new Date(today + 'T00:00:00Z');
                d.setUTCDate(d.getUTCDate() - 6);
                dateFilter = d.toISOString().slice(0, 10);
                rangeLabel = '7 Hari Terakhir';
            } else if (range === '30') {
                const d = new Date(today + 'T00:00:00Z');
                d.setUTCDate(d.getUTCDate() - 29);
                dateFilter = d.toISOString().slice(0, 10);
                rangeLabel = '30 Hari Terakhir';
            } else if (range === 'this_month') {
                dateFilter = firstDay;
                rangeLabel = 'Bulan Ini (' + WITA_MONTH_YEAR_FMT.format(nowReal) + ')';
            }

            const [
                lowStock, journals, todaySales, bulanSales, todayExp, sCountRow, eCountRow, bulanExp,
                sTren, eTren, hRows, payRows, workerRows, svcRows, customerRows, serviceTypes
            ] = await Promise.all([
                new Promise(r => db.all("SELECT * FROM inventory WHERE COALESCE(min_stock,5) > 0 AND stock <= COALESCE(min_stock,5) ORDER BY stock ASC", (e, rows) => r(rows || []))),
                new Promise(r => db.all("SELECT * FROM journals", (e, rows) => r(rows || []))),
                new Promise(r => db.get(`SELECT ${UNIT_COUNT_SQL} as c, COALESCE(SUM(price + COALESCE(discount,0)),0) as omzet FROM sales WHERE date(datetime(date, '+8 hours'))=date(?)`, [today], (e, row) => r(row || { c: 0, omzet: 0 }))),
                new Promise(r => db.get("SELECT COALESCE(SUM(price + COALESCE(discount,0)),0) as omzet FROM sales WHERE date(datetime(date, '+8 hours')) >= date(?)", [firstDay], (e, row) => r(row ? row.omzet : 0))),
                new Promise(r => db.get("SELECT COALESCE(SUM(amount),0) as total FROM expenses WHERE date(datetime(date, '+8 hours'))=date(?)", [today], (e, row) => r(row ? row.total : 0))),
                new Promise(r => db.get(`SELECT ${UNIT_COUNT_SQL} as c FROM sales`, (e, row) => r(row ? row.c : 0))),
                new Promise(r => db.get("SELECT COUNT(*) as c FROM expenses", (e, row) => r(row ? row.c : 0))),
                new Promise(r => db.get("SELECT COALESCE(SUM(amount),0) as total FROM expenses WHERE date(datetime(date, '+8 hours')) >= date(?)", [firstDay], (e, row) => r(row ? row.total : 0))),
                new Promise(r => db.all(`SELECT date(datetime(date, '+8 hours')) as tgl, ${UNIT_COUNT_SQL} as trx, COALESCE(SUM(price + COALESCE(discount,0)),0) as omzet FROM sales WHERE date(datetime(date, '+8 hours')) >= date(?) GROUP BY date(datetime(date, '+8 hours')) ORDER BY tgl ASC`, [dateFilter], (e, rows) => r(rows || []))),
                new Promise(r => db.all("SELECT date(datetime(date, '+8 hours')) as tgl, COALESCE(SUM(amount),0) as exp FROM expenses WHERE date(datetime(date, '+8 hours')) >= date(?) GROUP BY date(datetime(date, '+8 hours')) ORDER BY tgl ASC", [dateFilter], (e, rows) => r(rows || []))),
                new Promise(r => db.all(`SELECT strftime('%H', datetime(date, '+8 hours')) as jam, ${UNIT_COUNT_SQL} as count FROM sales WHERE date(datetime(date, '+8 hours')) >= date(?) GROUP BY jam ORDER BY jam ASC`, [dateFilter], (e, rows) => r(rows || []))),
                new Promise(r => db.all(`SELECT COALESCE(akun_kas, 'Kas Kecil') as akun, COUNT(*) as count, ${UNIT_COUNT_SQL} as units, COALESCE(SUM(price), 0) as total FROM sales WHERE date(datetime(date, '+8 hours')) >= date(?) GROUP BY akun`, [dateFilter], (e, rows) => r(rows || []))),
                new Promise(r => db.all("SELECT sc.worker_name, COUNT(CASE WHEN sc.motor_index > 0 THEN 1 END) as motor, COALESCE(SUM(sc.price), 0) as omzet, COALESCE(SUM(sc.commission), 0) as komisi FROM sale_commissions sc WHERE date(datetime(sc.date, '+8 hours')) >= date(?) GROUP BY sc.worker_name ORDER BY motor DESC", [dateFilter], (e, rows) => r(rows || []))),
                new Promise(r => db.all("SELECT service_name, price FROM sales WHERE date(datetime(date, '+8 hours')) >= date(?)", [dateFilter], (e, rows) => r(rows || []))),
                readRows("SELECT license_plate, service_name, date(date,'+8 hours') day FROM sales"),
                readRows('SELECT name,is_addon FROM services')
            ]);
            const byService = new Map(serviceTypes.map(s => [s.name, s]));
            const washes = customerRows.filter(row => (row.service_name || '').split(',').some(name =>
                isMainWashService(name.trim(), byService.get(name.trim()))));
            const customers = customerStats(washes, today, dateFilter);

            // Hitung saldo Kas, QRIS, & Bank
            let kasBesar = 0, kasKecil = 0, qrisSaldo = 0, bankSaldo = 0;
            journals.forEach(j => {
                if (j.account_type === 'Kas Besar') kasBesar += j.debit - j.credit;
                else if (j.account_type === 'Kas Kecil' || j.account_type === 'Kas') kasKecil += j.debit - j.credit;
                else if (j.account_type === 'QRIS') qrisSaldo += j.debit - j.credit;
                else if (j.account_type !== 'Pendapatan' && j.account_type !== 'Biaya' && j.account_type !== 'Modal' && j.account_type !== DISCOUNT_ACCOUNT) bankSaldo += j.debit - j.credit;
            });
            const totalDana = kasBesar + kasKecil + qrisSaldo + bankSaldo;

            const labaHari = (todaySales ? todaySales.omzet : 0) - todayExp;
            const labaBulan = bulanSales - bulanExp;

            // Gabungkan Tren Harian (Sales & Expense)
            const dateMap = {};
            sTren.forEach(r => {
                dateMap[r.tgl] = { tgl: r.tgl, omzet: r.omzet, trx: r.trx, exp: 0 };
            });
            eTren.forEach(r => {
                if (!dateMap[r.tgl]) dateMap[r.tgl] = { tgl: r.tgl, omzet: 0, trx: 0, exp: r.exp };
                else dateMap[r.tgl].exp = r.exp;
            });
            const dailyTrends = Object.values(dateMap).sort((a, b) => a.tgl.localeCompare(b.tgl));

            // Hitung metrik rentang terpilih
            let totalOmzetRange = 0;
            let totalTrxRange = 0;
            let totalExpRange = 0;
            dailyTrends.forEach(d => {
                totalOmzetRange += d.omzet;
                totalTrxRange += d.trx;
                totalExpRange += d.exp;
            });
            const aov = totalTrxRange > 0 ? Math.round(totalOmzetRange / totalTrxRange) : 0;
            const labaRange = totalOmzetRange - totalExpRange;

            // Agregasi Layanan Terlaris (Top Services)
            const svcMap = {};
            svcRows.forEach(r => {
                (r.service_name || '').split(',').forEach(s => {
                    const name = s.trim();
                    if (name) {
                        if (!svcMap[name]) svcMap[name] = { name, count: 0, revenue: 0 };
                        svcMap[name].count += 1;
                        svcMap[name].revenue += (r.price || 0);
                    }
                });
            });
            const topServices = Object.values(svcMap).sort((a, b) => b.count - a.count);
            const usageData = await computeInventoryUsageData();
            const cutoff14Days = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
            const inventoryWatch = {
                nearLimit: (usageData.assignments || []).filter(a => a.usageStatus === 'mendekati' || a.usageStatus === 'melewati'),
                borosCycles: usageData.cycles.filter(c => c.status === 'boros' && c.ended_at >= cutoff14Days).slice(0, 5)
            };

            res.render('dashboard', {
                lowStock,
                inventoryWatch,
                totalSales: sCountRow,
                totalExpenses: eCountRow,
                kpiTodaySales: todaySales,
                kpiBulanOmzet: bulanSales,
                kpiTodayExp: todayExp,
                labaHari,
                labaBulan,
                kasBesar,
                kasKecil,
                qrisSaldo,
                bankSaldo,
                totalKas: totalDana,
                tren: dailyTrends,
                // Data Analitik & Grafik
                range,
                rangeLabel,
                customers,
                totalOmzetRange,
                totalTrxRange,
                totalExpRange,
                labaRange,
                aov,
                dailyTrends,
                peakHours: hRows,
                payments: payRows,
                workers: workerRows,
                topServices
            });
        } catch (err) {
            console.error('[Dashboard Error]', err);
            res.status(500).send('Terjadi kesalahan memuat dashboard: ' + err.message);
        }
    } else if (req.session.user.role === 'admin') {
        res.redirect('/sales');
    } else {
        res.redirect('/absen');
    }
});

// Routes - Sales (Phase 3 formal: filter tanggal, search, pagination + kas kecil + akun dinamis)
app.get('/sales/orders', requireAdminOrOwner, async (req, res) => {
    res.json({ orders: await orders.list() });
});
app.post('/sales/orders/:id/cancel', requireAdminOrOwner, orders.cancel);

app.get('/sales', requireAdminOrOwner, async (req, res) => {
    res.locals.openOrders = await orders.list();
    const { from, to, search, page, limit } = req.query;
    const pageNum = Math.max(1, parseInt(page) || 1);
    const limitNum = Math.min(50, Math.max(5, parseInt(limit) || 10));
    const offset = (pageNum - 1) * limitNum;

    let where = [];
    let params = [];
    if (from) { where.push("date(datetime(date, '+8 hours')) >= date(?)"); params.push(from); }
    if (to) { where.push("date(datetime(date, '+8 hours')) <= date(?)"); params.push(to); }
    if (search && String(search).trim()) {
        const s = `%${String(search).trim()}%`;
        const key = plateKey(search);
        where.push(`(customer_name LIKE ? OR license_plate LIKE ? OR COALESCE(motor_name, '') LIKE ?
            OR service_name LIKE ? OR worker_name LIKE ?
            OR REPLACE(REPLACE(REPLACE(UPPER(license_plate),' ',''),'-',''),'.','') LIKE ?)`);
        params.push(s, s, s, s, s, key ? '%' + key + '%' : s);
    }
    const whereClause = where.length ? "WHERE " + where.join(" AND ") : "";

    db.all("SELECT * FROM services WHERE isActive=1 ORDER BY price ASC, name ASC", (err, services) => {
        db.all("SELECT * FROM workers WHERE COALESCE(role, 'Pencuci') = 'Pencuci' AND (resigned_on IS NULL OR resigned_on >= ?) ORDER BY name ASC", [getWitaDateStr()], (err, workers) => {
            db.all("SELECT * FROM accounts WHERE (name='Kas Kecil' OR type='QRIS') ORDER BY type, name ASC", (e, akunBayar)=>{
                db.all("SELECT * FROM journals WHERE account_type IN ('Kas Kecil','Kas')", (e, kasRows)=>{
                    let kasKecil=0;
                    (kasRows||[]).forEach(j=> kasKecil+= j.debit - j.credit);
                    db.all("SELECT * FROM journals WHERE " + QRIS_JOURNALS, (eQ, qrisRows)=>{
                        let qrisSaldo=0;
                        (qrisRows||[]).forEach(j=> qrisSaldo+= j.debit - j.credit);
                        db.get(`SELECT COUNT(*) as total FROM sales ${whereClause}`, params, (err, countRow) => {
                            const total = countRow ? countRow.total : 0;
                            const totalPages = Math.max(1, Math.ceil(total / limitNum));
                            const safePage = Math.min(pageNum, totalPages);
                            const safeOffset = (safePage - 1) * limitNum;
                            db.all(`SELECT * FROM sales ${whereClause} ORDER BY id DESC LIMIT ? OFFSET ?`, [...params, limitNum, safeOffset], (err, recentSales) => {
                                const cuciServices = (services || [])
                                    .filter(s => isMainWashService(s.name, s))
                                    .sort((a, b) => ((/free/i.test(a.name) ? 1 : 0) - (/free/i.test(b.name) ? 1 : 0)) || ((a.price || 0) - (b.price || 0)));
                                const addonServices = (services || [])
                                    .filter(s => !isMainWashService(s.name, s))
                                    .sort((a, b) => (a.price || 0) - (b.price || 0));
                                db.all("SELECT number FROM vouchers WHERE COALESCE(is_used, 0) = 0 ORDER BY number ASC", (eV, voucherRows) => {
                                    const vouchersAvailable = (voucherRows || []).map(r => r.number);
                                    res.render('sales', { services, cuciServices, addonServices, workers, accounts: akunBayar, recentSales, total, totalPages, currentPage: safePage, limit: limitNum, query: { from: from||'', to: to||'', search: search||'' }, kasKecil, qrisSaldo, vouchersAvailable, voucherDiscount: VOUCHER_DISCOUNT, voucherMaxNumber: VOUCHER_MAX_NUMBER, voucherCommission: getVoucherCommissionCached() });
                                });
                            });
                        });
                    });
                });
            });
        });
    });
});

app.post('/sales', requireAdminOrOwner, upload.fields([
    { name: 'photo', maxCount: 1 },
    { name: 'photo_fallback', maxCount: 1 },
    { name: 'promo_photo', maxCount: 1 },
    { name: 'promo_photo_fallback', maxCount: 1 },
    { name: 'voucher_photo', maxCount: 1 },
    { name: 'voucher_photo_fallback', maxCount: 1 }
]), async (req, res) => {
    if (!req.body) return res.status(400).send('Data penjualan wajib diisi.');
    res.once('finish', () => {
        const id = String(req.body.client_tx_id || '');
        const ref = /^[\w-]{1,80}$/.test(id) ? id : '-';
        console.log(`[Penjualan] ${req.body.intent === 'start' ? 'mulai' : 'bayar'} ${ref} HTTP ${res.statusCode}`);
    });
    function cleanupFiles() {
        for (const file of Object.values(req.files || {}).flat()) {
            if (file.path) { try { fs.unlinkSync(file.path); } catch (_) {} }
        }
    }
    try {
        if (!await orders.prepare(req, res, cleanupFiles)) return;
    } catch (err) {
        cleanupFiles();
        return orders.fail(res, err);
    }
    const starting = req.body.intent === 'start';
    const { customer_name, license_plate, worker_name, akun_kas } = req.body;
    // dukung multi layanan: service_names bisa array, atau service_name single (backward compat)
    let serviceNames = req.body.service_names || req.body.service_name;
    if (!serviceNames) serviceNames = [];
    if (!Array.isArray(serviceNames)) serviceNames = [serviceNames];
    serviceNames = serviceNames.filter(s=>s && String(s).trim()).map(s=>String(s).trim());
    const service_name = serviceNames.join(', ');
    const admin_name = req.session.user.username;
    const formPrice = parseRupiah(req.body.price);
    let kasAkun = akun_kas && String(akun_kas).trim() ? String(akun_kas).trim() : 'Kas Kecil';

    const isPromoGrab = req.body.is_promo_grab === '1' || req.body.is_promo_grab === 'true' || req.body.promo_name === 'Promo Driver Grab';
    const isVoucher = req.body.is_voucher === '1' || req.body.is_voucher === 'true';
    const voucherNumberRaw = String(req.body.voucher_number || '').trim();
    const voucherNumber = isVoucher ? parseInt(voucherNumberRaw, 10) : null;

    const qrisFile = (req.files && ((req.files['photo'] && req.files['photo'][0]) || (req.files['photo_fallback'] && req.files['photo_fallback'][0]))) || req.file || null;
    const promoFile = (req.files && ((req.files['promo_photo'] && req.files['promo_photo'][0]) || (req.files['promo_photo_fallback'] && req.files['promo_photo_fallback'][0]))) || null;
    const voucherFile = (req.files && ((req.files['voucher_photo'] && req.files['voucher_photo'][0]) || (req.files['voucher_photo_fallback'] && req.files['voucher_photo_fallback'][0]))) || null;

    if (starting && (isPromoGrab || isVoucher || qrisFile || promoFile || voucherFile || akun_kas)) {
        cleanupFiles();
        return res.status(400).send('Pilih promo dan metode pembayaran saat pelanggan membayar.');
    }
    if (!isValidName(customer_name,2) || !isValidPlat(license_plate) || !plateKeys(license_plate).length || serviceNames.length===0 || typeof worker_name !== 'string' || !worker_name.trim()) {
        cleanupFiles();
        return res.status(400).send('Validasi gagal: Nama (≥2) / Plat alfanumerik 2-150 (contoh: DD 1234 ABC atau DD 1234 AB / DD 5678 CD) / Pekerja wajib & pilih minimal 1 layanan. <a href="/sales">Kembali</a>');
    }

    // Satu transaksi hanya boleh memakai SATU jenis promo: Voucher ATAU Driver Grab
    if (isVoucher && isPromoGrab) {
        cleanupFiles();
        return res.status(400).send('Validasi gagal: Voucher Diskon dan Promo Driver Grab tidak boleh digabung dalam satu transaksi. Pilih salah satu. <a href="/sales">Kembali</a>');
    }

    // Validasi dasar voucher (nomor 1-100 & foto wajib)
    if (isVoucher) {
        if (!Number.isInteger(voucherNumber) || voucherNumber < 1 || voucherNumber > VOUCHER_MAX_NUMBER) {
            cleanupFiles();
            return res.status(400).send(`Validasi gagal: Nomor voucher wajib diisi dan harus antara 1 s/d ${VOUCHER_MAX_NUMBER}. <a href="/sales">Kembali</a>`);
        }
        if (!voucherFile) {
            cleanupFiles();
            return res.status(400).send('Validasi gagal: Transaksi Voucher WAJIB melampirkan foto voucher yang diserahkan pelanggan. <a href="/sales">Kembali</a>');
        }
    }

    // Validasi Promo Driver Grab
    if (isPromoGrab && !promoFile) {
        cleanupFiles();
        return res.status(400).send('Validasi gagal: Transaksi Promo Driver Grab WAJIB melampirkan foto bukti (layar aplikasi Grab Driver aktif / helm/jaket atribut Grab)! <a href="/sales">Kembali</a>');
    }

    // validasi akun kas: penjualan hanya Kas Kecil & QRIS
    db.all("SELECT name, type FROM accounts WHERE name='Kas Kecil' OR type='QRIS'", (e, accRows)=>{
        if (e) { cleanupFiles(); return orders.fail(res, e); }
        const accMap = new Map((accRows||[]).map(r=>[r.name, r.type]));
        if (!starting && ((!String(akun_kas || '').trim() && (req.body.intent || req.body.order_id)) || !accMap.has(kasAkun))) {
            cleanupFiles();
            return res.status(400).send('Pilih metode pembayaran yang tersedia.');
        }

        const isQris = accMap.get(kasAkun) === 'QRIS' || kasAkun.toLowerCase().includes('qris');

        db.all('SELECT name, price, commission, is_addon FROM services WHERE isActive=1', async (e, rows)=>{
            if (e) { cleanupFiles(); return orders.fail(res, e); }
            const serviceMap = new Map((rows||[]).map(r=>[r.name, r]));
            const validNames = new Set((rows||[]).map(r=>r.name));
            const invalid = serviceNames.filter(n=>!validNames.has(n));
            if (invalid.length>0) {
                cleanupFiles();
                return res.status(400).send('Layanan tidak tersedia. Periksa daftar layanan di Master.');
            }

            // Validasi bisnis: Cek batasan paket cuci motor per transaksi (Maksimal sesuai jumlah motor)
            const motorCount = parseInt(req.body.motor_count || '1', 10);
            const platSlashes = (license_plate.match(/\//g) || []).length;
            const effectiveMotorCount = Math.max(isNaN(motorCount) || motorCount < 1 ? 1 : motorCount, platSlashes + 1);
            const cuciMotorServices = serviceNames.filter(n => isMainWashService(n, serviceMap.get(n)));

            if (cuciMotorServices.length > effectiveMotorCount) {
                cleanupFiles();
                const pesan = effectiveMotorCount > 1 
                    ? `Validasi gagal: Maksimal ${effectiveMotorCount} paket Cuci Motor untuk transaksi ${effectiveMotorCount} Motor. Layanan tambahan seperti Poles Helm dapat dipilih bersamaan. <a href="/sales">Kembali</a>` 
                    : 'Validasi gagal: Hanya boleh memilih 1 jenis paket Cuci Motor per transaksi. Gunakan mode multi-motor jika ingin membayar lebih dari 1 motor sekaligus. <a href="/sales">Kembali</a>';
                return res.status(400).send(pesan);
            }

            // Ambil rincian pencuci per motor jika dikirim (Mode Multi-Motor)
            let motorWorkers = req.body.motor_workers;
            if (typeof motorWorkers === 'string') motorWorkers = [motorWorkers];
            else if (!Array.isArray(motorWorkers)) motorWorkers = [];

            let motorPlats = req.body.motor_plats;
            if (typeof motorPlats === 'string') motorPlats = [motorPlats];
            else if (!Array.isArray(motorPlats)) motorPlats = [];

            let motorNames = req.body.motor_names;
            if (typeof motorNames === 'string') motorNames = [motorNames];
            else if (!Array.isArray(motorNames)) motorNames = [];

            if (motorWorkers.length > 0 && cuciMotorServices.length !== motorWorkers.length) {
                cleanupFiles();
                return res.status(400).send(`Validasi gagal: Jumlah paket cuci (${cuciMotorServices.length}) harus sesuai dengan jumlah motor (${motorWorkers.length}). <a href="/sales">Kembali</a>`);
            }

            if (starting) {
                const multi = effectiveMotorCount > 1;
                const keys = plateKeys(license_plate);
                if (keys.length !== effectiveMotorCount || cuciMotorServices.length !== effectiveMotorCount ||
                    (multi && (motorWorkers.length !== effectiveMotorCount || motorPlats.length !== effectiveMotorCount ||
                        motorPlats.some((p, i) => typeof p !== 'string' || plateKey(p) !== keys[i]) ||
                        motorWorkers.some(w => typeof w !== 'string' || !w.trim())))) {
                    return res.status(400).send('Isi plat yang berbeda, paket cuci, dan pencuci untuk setiap motor.');
                }
                const details = {
                    customer_name, license_plate, worker_name, phone: String(req.body.phone || '').slice(0, 20),
                    motor_count: effectiveMotorCount, motor_name: String(req.body.motor_name || '').slice(0, 180),
                    service_names: serviceNames, motor_workers: motorWorkers, motor_plats: motorPlats, motor_names: motorNames,
                    addon_worker: req.body.addon_worker || '',
                    subtotal: serviceNames.reduce((sum, name) => sum + Number(serviceMap.get(name).price), 0)
                };
                try {
                    return await orders.start(res, req.body.client_tx_id.trim(), details, admin_name);
                } catch (err) { return orders.fail(res, err); }
            }

            // Hitung total komisi pencuci.
            // Khusus transaksi voucher: komisi dibuat flat sesuai pengaturan Master (default Rp4.000 per layanan).
            const voucherCommissionValue = isVoucher
                ? await getSettingRupiah('voucher_commission', VOUCHER_COMMISSION)
                : VOUCHER_COMMISSION;
            const commissionForService = (svc) => isVoucher
                ? voucherCommissionValue
                : (svc && typeof svc.commission === 'number' ? svc.commission : 0);

            let totalKomisi = 0;
            serviceNames.forEach(name => {
                totalKomisi += commissionForService(serviceMap.get(name));
            });

            // Subtotal dihitung dari harga layanan di database (bukan dari input kasir)
            let serviceSubtotal = 0;
            serviceNames.forEach(name => {
                const svc = serviceMap.get(name);
                if (svc) serviceSubtotal += Number(svc.price || 0);
            });

            // Diskon: Voucher Rp25.000 (cap subtotal) ATAU Grab Rp5.000/motor (cap subtotal)
            let discount = 0;
            if (isVoucher) discount = Math.min(VOUCHER_DISCOUNT, serviceSubtotal);
            else if (isPromoGrab) discount = Math.min(5000 * effectiveMotorCount, serviceSubtotal);

            const promoName = isVoucher ? `Voucher #${voucherNumber}` : (isPromoGrab ? 'Promo Driver Grab' : null);

            // Harga final: voucher dipaksa server (subtotal - diskon); Grab mengikuti input form (net)
            const salePrice = isVoucher ? Math.max(0, serviceSubtotal - discount) : formPrice;

            if (isVoucher) {
                if (!(serviceSubtotal > 0)) {
                    cleanupFiles();
                    return res.status(400).send('Validasi gagal: Subtotal layanan tidak valid untuk voucher. <a href="/sales">Kembali</a>');
                }
            } else if (isNaN(salePrice) || salePrice < 1000) {
                cleanupFiles();
                return res.status(400).send('Validasi gagal: Harga harus angka ≥ 1000 (boleh format 15.000). <a href="/sales">Kembali</a>');
            }

            if (salePrice < 0) {
                cleanupFiles();
                return res.status(400).send('Validasi gagal: Harga tidak boleh negatif. <a href="/sales">Kembali</a>');
            }

            // QRIS wajib bukti hanya jika ada uang yang dibayar (transaksi gratis voucher tidak perlu bukti)
            if (isQris && salePrice > 0 && !qrisFile) {
                cleanupFiles();
                return res.status(400).send('Validasi gagal: Transaksi QRIS WAJIB melampirkan foto bukti pembayaran! <a href="/sales">Kembali</a>');
            }

            // Hanya bersihkan unggahan dari permintaan ini yang tidak jadi dipakai.
            let photoUrl = null, promoPhotoUrl = null, voucherPhotoUrl = null;
            function discardProofs() {
                cleanupFiles();
                for (const url of [photoUrl, promoPhotoUrl, voucherPhotoUrl]) {
                    if (url?.startsWith('https://')) void deleteFromSupabaseByUrl(url);
                }
            }
            // Bukti yang hanya tersimpan di disk Render bisa hilang setelah restart.
            function pendingPhoto() {
                discardProofs();
                return res.status(503).json({ error: 'Foto belum tersimpan di cloud. Pengiriman akan diulang.' });
            }
            if (qrisFile) {
                photoUrl = '/uploads/' + qrisFile.filename;
                const remoteName = 'qris/' + qrisFile.filename;
                const cloudUrl = await uploadToSupabase(qrisFile.path, remoteName, qrisFile.mimetype);
                if (cloudUrl) photoUrl = cloudUrl;
                else if (cloudSync.isCloudSyncAllowed()) return pendingPhoto();
            }

            if (isPromoGrab && promoFile) {
                promoPhotoUrl = '/uploads/' + promoFile.filename;
                const remoteName = 'promo/' + promoFile.filename;
                const cloudUrl = await uploadToSupabase(promoFile.path, remoteName, promoFile.mimetype);
                if (cloudUrl) promoPhotoUrl = cloudUrl;
                else if (cloudSync.isCloudSyncAllowed()) return pendingPhoto();
            } else if (promoFile && promoFile.path) {
                try { fs.unlinkSync(promoFile.path); } catch (e) {}
            }

            if (isVoucher && voucherFile) {
                voucherPhotoUrl = '/uploads/' + voucherFile.filename;
                const remoteName = 'voucher/' + voucherFile.filename;
                const cloudUrl = await uploadToSupabase(voucherFile.path, remoteName, voucherFile.mimetype);
                if (cloudUrl) voucherPhotoUrl = cloudUrl;
                else if (cloudSync.isCloudSyncAllowed()) return pendingPhoto();
            } else if (voucherFile && voucherFile.path) {
                try { fs.unlinkSync(voucherFile.path); } catch (e) {}
            }

            let finalMotorName = String(req.body.motor_name || '').trim().slice(0, 150);
            if (motorWorkers.length > 0 && motorNames.length > 0) {
                const cleanedMotorNames = motorNames.map(m => String(m || '').trim().slice(0, 60)).filter(Boolean);
                if (cleanedMotorNames.length > 0) {
                    finalMotorName = cleanedMotorNames.join(' / ').slice(0, 180);
                }
            }

            let finalWorkerName = worker_name;
            if (motorWorkers.length > 0) {
                const uniqueWorkers = [...new Set(motorWorkers.map(w => (w || '').trim()).filter(Boolean))];
                if (uniqueWorkers.length > 0) {
                    finalWorkerName = uniqueWorkers.join(', ');
                }
            }

            let committed = false;
            try {
                const txDate = getCurrentUtcSqlTimestamp();
                const phoneNum = String(req.body.phone || '').trim();
                const clientTxId = (req.body.client_tx_id && typeof req.body.client_tx_id === 'string')
                    ? req.body.client_tx_id.trim().slice(0, 80) || null
                    : null;
                const layananDesc = serviceNames.length > 1 ? `(${serviceNames.join(' + ')})` : serviceNames[0];
                const promoDesc = discount > 0 ? ` [${promoName} -Rp ${discount.toLocaleString('id-ID')}]` : '';
                const journalDesc = `Pendapatan Jasa Cuci - Plat: ${license_plate} ${layananDesc}${promoDesc} → ${kasAkun}`;

                const txResult = await db.runTransaction(async (tx) => {
                    const previousId = await orders.guardPayment(tx, req.body, clientTxId);
                    if (previousId) return { id: previousId, deduplicated: true };
                    const assigned = new Set([...motorWorkers, worker_name, req.body.addon_worker]
                        .filter(Boolean).map(name => String(name).trim().toLowerCase()));
                    const retired = await tx.all('SELECT name FROM workers WHERE resigned_on < ?', [getWitaDateStr()]);
                    if (retired.some(w => assigned.has(w.name.trim().toLowerCase()))) {
                        throw Object.assign(new Error('Pencuci sudah resign. Pilih pencuci aktif.'), {statusCode:400});
                    }
                    const recentDup = !req.body.order_id && await tx.get(
                        `SELECT id FROM sales
                         WHERE LOWER(TRIM(customer_name)) = LOWER(TRIM(?))
                           AND UPPER(TRIM(license_plate)) = UPPER(TRIM(?))
                           AND COALESCE(service_name, '') = ?
                           AND ABS(COALESCE(price, 0) - ?) < 0.01
                           AND COALESCE(worker_name, '') = ?
                           AND COALESCE(akun_kas, 'Kas Kecil') = ?
                           AND ABS(strftime('%s', ?) - strftime('%s', date)) <= 15
                         ORDER BY id DESC LIMIT 1`,
                        [customer_name, license_plate, service_name, salePrice, finalWorkerName, kasAkun, txDate]
                    );
                    if (recentDup) {
                        if (req.body.intent === 'pay') {
                            throw Object.assign(new Error(`Transaksi serupa sudah tersimpan. Periksa struk #${recentDup.id}.`), { statusCode: 409 });
                        }
                        return { id: recentDup.id, deduplicated: true };
                    }

                    // Validasi & kunci voucher di dalam transaksi agar nomor tidak bisa dipakai dua kali
                    if (isVoucher) {
                        const voucherRow = await tx.get("SELECT number, is_used FROM vouchers WHERE number = ?", [voucherNumber]);
                        if (!voucherRow) {
                            const errVoucher = new Error(`Voucher #${voucherNumber} tidak ditemukan.`);
                            errVoucher.statusCode = 400;
                            throw errVoucher;
                        }
                        if (Number(voucherRow.is_used) === 1) {
                            const errVoucher = new Error(`Voucher #${voucherNumber} sudah pernah digunakan dan tidak bisa dipakai lagi.`);
                            errVoucher.statusCode = 400;
                            throw errVoucher;
                        }
                    }

                    const saleRes = await tx.run(
                        `INSERT INTO sales (customer_name, license_plate, motor_name, service_name, price, worker_name, admin_name, phone, akun_kas, photo, commission, discount, promo_name, promo_photo, voucher_number, voucher_photo, client_tx_id, date) 
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [customer_name, license_plate, finalMotorName, service_name, salePrice, finalWorkerName, admin_name, phoneNum, kasAkun, photoUrl, totalKomisi, discount, promoName, promoPhotoUrl, isVoucher ? voucherNumber : null, voucherPhotoUrl, clientTxId, txDate]
                    );
                    const newSaleId = saleRes.lastID;

                    if (isVoucher) {
                        const voucherUpdate = await tx.run(
                            "UPDATE vouchers SET is_used = 1, sale_id = ?, used_at = ?, photo = ? WHERE number = ? AND COALESCE(is_used, 0) = 0",
                            [newSaleId, txDate, voucherPhotoUrl, voucherNumber]
                        );
                        if (!voucherUpdate.changes) {
                            const errVoucher = new Error(`Voucher #${voucherNumber} baru saja digunakan transaksi lain. Silakan pilih nomor voucher lain.`);
                            errVoucher.statusCode = 400;
                            throw errVoucher;
                        }
                    }

                    // Rekam komisi per motor ke sale_commissions
                    if (motorWorkers.length > 0) {
                        const platTokens = license_plate.split('/').map(p => p.trim());
                        const motorNameTokens = finalMotorName.split('/').map(m => m.trim());
                        for (let idx = 0; idx < motorWorkers.length; idx++) {
                            const workerNameForSlot = (motorWorkers[idx] || worker_name).trim();
                            const svcNameForSlot = cuciMotorServices[idx] || serviceNames[idx] || serviceNames[0];
                            const platForSlot = (motorPlats[idx] || platTokens[idx] || license_plate).trim();
                            const motorNameForSlot = String(motorNames[idx] || motorNameTokens[idx] || '').trim().slice(0, 60);
                            const svcObj = serviceMap.get(svcNameForSlot);
                            const commVal = commissionForService(svcObj);
                            const priceVal = svcObj && typeof svcObj.price === 'number' ? svcObj.price : 0;

                            await tx.run(
                                `INSERT INTO sale_commissions (sale_id, motor_index, license_plate, motor_name, service_name, worker_name, commission, price, date)
                                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                                [newSaleId, idx + 1, platForSlot, motorNameForSlot, svcNameForSlot, workerNameForSlot, commVal, priceVal, txDate]
                            );
                        }

                        // Rekam layanan tambahan (seperti Poles Helm / Coating) jika ada
                        const addonServices = serviceNames.filter(n => !isMainWashService(n, serviceMap.get(n)));
                        const fallbackAddonWorker = (req.body.addon_worker || motorWorkers[0] || worker_name).trim();
                        for (const addonName of addonServices) {
                            const svcObj = serviceMap.get(addonName);
                            const commVal = commissionForService(svcObj);
                            const priceVal = svcObj && typeof svcObj.price === 'number' ? svcObj.price : 0;
                            await tx.run(
                                `INSERT INTO sale_commissions (sale_id, motor_index, license_plate, motor_name, service_name, worker_name, commission, price, date)
                                 VALUES (?, 0, '(Tambahan)', '', ?, ?, ?, ?, ?)`,
                                [newSaleId, addonName, fallbackAddonWorker, commVal, priceVal, txDate]
                            );
                        }
                    } else {
                        // Mode 1 Motor Biasa
                        await tx.run(
                            `INSERT INTO sale_commissions (sale_id, motor_index, license_plate, motor_name, service_name, worker_name, commission, price, date)
                             VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`,
                            [newSaleId, license_plate, finalMotorName, service_name, worker_name, totalKomisi, salePrice, txDate]
                        );
                    }

                    // Jurnal formal (Opsi 2):
                    // Debit Kas/QRIS (net) + Debit Diskon Penjualan (diskon) ; Kredit Pendapatan (bruto)
                    const grossAmount = salePrice + discount;
                    if (grossAmount > 0) {
                        const journalLines = [];
                        if (salePrice > 0) journalLines.push({ account: kasAkun, debit: salePrice, credit: 0 });
                        if (discount > 0) journalLines.push({ account: DISCOUNT_ACCOUNT, debit: discount, credit: 0 });
                        journalLines.push({ account: 'Pendapatan', debit: 0, credit: grossAmount });
                        await recordJournalLines(tx, {
                            date: txDate,
                            description: journalDesc,
                            lines: journalLines
                        });
                    }

                    await orders.finish(tx, req.body.order_id, newSaleId, admin_name);
                    return { id: newSaleId, deduplicated: false };
                });

                committed = true;
                if (txResult.deduplicated) {
                    discardProofs();
                    console.log(`[POST /sales] Duplikat dicegah -> redirect ke /receipt/${txResult.id}`);
                }
                await orders.confirm(res, { saleId: txResult.id, duplicate: txResult.deduplicated });
            } catch (err) {
                console.error('[POST /sales transaction error]', err);
                if (!committed) discardProofs();
                return orders.fail(res, err);
            }
        });
    });
});

// Hapus / batalkan transaksi penjualan (Khusus Owner - aman dengan jurnal reversal)
app.post('/sales/delete', requireOwner, async (req, res) => {
    const saleId = parseInt(req.body?.id, 10);
    if (!saleId || isNaN(saleId)) {
        return res.status(400).send('Validasi gagal: ID transaksi tidak valid. <a href="/sales">Kembali</a>');
    }
    try {
        const deletedSale = await db.runTransaction(async (tx) => {
            const sale = await tx.get("SELECT * FROM sales WHERE id = ?", [saleId]);
            if (!sale) {
                const errNotFound = new Error('Transaksi penjualan tidak ditemukan.');
                errNotFound.statusCode = 404;
                throw errNotFound;
            }
            const amount = Number(sale.price || 0);
            const discountAmount = Number(sale.discount || 0);
            const revAkun = (sale.akun_kas && String(sale.akun_kas).trim()) ? String(sale.akun_kas).trim() : 'Kas Kecil';
            // Transaksi lama (Grab sebelum fitur voucher) hanya punya jurnal neto tanpa baris Diskon Penjualan.
            // Deteksi agar reversal tetap balance dan tidak memunculkan saldo diskon palsu.
            let hasDiscountJournal = false;
            if (discountAmount > 0) {
                const discountLine = await tx.get(
                    "SELECT id FROM journals WHERE date = ? AND account_type = ? AND description LIKE ? LIMIT 1",
                    [sale.date, DISCOUNT_ACCOUNT, `%${sale.license_plate || ''}%`]
                );
                hasDiscountJournal = Boolean(discountLine);
            }
            const reversalGross = hasDiscountJournal ? (amount + discountAmount) : amount;
            if (reversalGross > 0) {
                const reversalLines = [{ account: 'Pendapatan', debit: reversalGross, credit: 0 }];
                if (amount > 0) reversalLines.push({ account: revAkun, debit: 0, credit: amount });
                if (hasDiscountJournal && discountAmount > 0) reversalLines.push({ account: DISCOUNT_ACCOUNT, debit: 0, credit: discountAmount });
                await recordJournalLines(tx, {
                    date: getCurrentUtcSqlTimestamp(),
                    description: `Pembatalan/Hapus Duplikat Penjualan #${sale.id} - Plat: ${sale.license_plate || '-'} (${sale.service_name || '-'}) → ${revAkun}`,
                    lines: reversalLines
                });
            }
            // Bebaskan kembali nomor voucher agar bisa dipakai ulang
            if (sale.voucher_number) {
                await tx.run(
                    "UPDATE vouchers SET is_used = 0, sale_id = NULL, used_at = NULL, photo = NULL WHERE sale_id = ? OR number = ?",
                    [sale.id, sale.voucher_number]
                );
            }
            await tx.run("DELETE FROM sale_commissions WHERE sale_id = ?", [sale.id]);
            await orders.voidSale(tx, sale, req.session.user.username);
            await tx.run("DELETE FROM sales WHERE id = ?", [sale.id]);
            return sale;
        });

        for (const photoPath of [deletedSale.photo, deletedSale.promo_photo, deletedSale.voucher_photo]) {
            if (!photoPath) continue;
            if (String(photoPath).startsWith('/uploads/')) {
                const stillUsed = await new Promise(resolve => {
                    db.get("SELECT id FROM sales WHERE photo = ? OR promo_photo = ? OR voucher_photo = ? LIMIT 1", [photoPath, photoPath, photoPath], (e, row) => resolve(Boolean(row)));
                });
                if (!stillUsed) {
                    const localPath = path.join(__dirname, 'data', 'uploads', path.basename(photoPath));
                    try { if (fs.existsSync(localPath)) fs.unlinkSync(localPath); } catch (_) {}
                }
            } else if (String(photoPath).startsWith('http')) {
                await deleteFromSupabaseByUrl(photoPath);
            }
        }

        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Sales Delete] uploadDbNow error:', e.message); }
        res.redirect('/sales?success=' + encodeURIComponent(`Transaksi #${deletedSale.id} (${deletedSale.license_plate}) berhasil dihapus & saldo dikoreksi.`));
    } catch (err) {
        if (err && err.statusCode === 404) {
            return res.status(404).send(`${err.message} <a href="/sales">Kembali</a>`);
        }
        console.error('[POST /sales/delete error]', err);
        return res.status(500).send('Gagal menghapus transaksi penjualan: ' + err.message + ' <a href="/sales">Kembali</a>');
    }
});

// Route - Receipt
app.get('/receipt/:id', requireAdminOrOwner, (req, res) => {
    const saleId = req.params.id;
    db.get("SELECT * FROM sales WHERE id = ?", [saleId], (err, sale) => {
        if (err || !sale) return res.send('Transaksi tidak ditemukan.');
        
        db.all("SELECT * FROM sale_commissions WHERE sale_id = ? ORDER BY motor_index ASC, id ASC", [saleId], (errComm, commRows) => {
            // Ambil rincian harga per layanan dari database services
            db.all("SELECT name, price FROM services", (errSvc, services) => {
                const svcPriceMap = {};
                (services || []).forEach(s => {
                    if (s.name) svcPriceMap[s.name.trim().toLowerCase()] = s.price;
                });

                const rawItems = (sale.service_name || '').split(',').map(s => s.trim()).filter(Boolean);
                const serviceItems = rawItems.map(item => {
                    const lower = item.toLowerCase();
                    const itemPrice = svcPriceMap[lower] || (rawItems.length === 1 ? sale.price : 0);
                    return { name: item, price: itemPrice };
                });

                // Hitung nomor urutan transaksi pada tanggal tersebut (reset harian WITA)
                db.get(
                    "SELECT COUNT(*) as daily_seq FROM sales WHERE date(datetime(date, '+8 hours')) = date(datetime(?, '+8 hours')) AND id <= ?",
                    [sale.date, sale.id],
                    (err2, seqRow) => {
                        const dailySeq = (seqRow && seqRow.daily_seq) ? seqRow.daily_seq : 1;
                        const format = cachedShopSettings.receipt_number_format || 'daily';
                        const receiptNumber = formatReceiptNumber(sale, dailySeq, format);
                        res.render('receipt', { 
                            sale, 
                            serviceItems,
                            workerItems: commRows || [],
                            dailySeq, 
                            receiptNumber, 
                            shopSettings: cachedShopSettings, 
                            isPreview: false,
                            layout: false 
                        });
                    }
                );
            });
        });
    });
});

// Route - Receipt Preview (Mode Pratinjau Desain Struk untuk Owner)
app.get('/receipt-preview', requireOwner, (req, res) => {
    db.all("SELECT name, price FROM services WHERE isActive = 1 ORDER BY id ASC LIMIT 2", (errSvc, services) => {
        let dummyItems = [];
        let totalPrice = 0;
        let serviceNames = [];
        if (services && services.length > 0) {
            dummyItems = services.map(s => ({ name: s.name, price: s.price }));
            totalPrice = dummyItems.reduce((acc, curr) => acc + curr.price, 0);
            serviceNames = dummyItems.map(s => s.name).join(', ');
        } else {
            dummyItems = [{ name: 'Cuci Motor Kecil', price: 25000 }];
            totalPrice = 25000;
            serviceNames = 'Cuci Motor Kecil';
        }

        const dummySale = {
            id: 101,
            date: new Date().toISOString(),
            customer_name: 'Budi Santoso',
            license_plate: 'DD 1234 AB',
            motor_name: 'Honda Vario 160',
            worker_name: 'Agus',
            service_name: serviceNames,
            price: totalPrice,
            akun_kas: 'Kas Kecil (Tunai)',
            admin_name: req.session.user ? req.session.user.username : 'owner',
            phone: '081234567890'
        };
        const format = cachedShopSettings.receipt_number_format || 'daily';
        const receiptNumber = formatReceiptNumber(dummySale, 1, format);
        res.render('receipt', { 
            sale: dummySale, 
            serviceItems: dummyItems,
            workerItems: [],
            dailySeq: 1, 
            receiptNumber, 
            shopSettings: cachedShopSettings, 
            isPreview: true,
            layout: false 
        });
    });
});

// Halaman Owner: Monitoring Voucher Diskon Rp25.000 (nomor 1-100)
app.get('/voucher', requireOwner, (req, res) => {
    const status = String(req.query.status || '').trim();
    const search = String(req.query.search || '').trim();
    const where = [];
    const params = [];
    if (status === 'used') where.push("COALESCE(v.is_used, 0) = 1");
    else if (status === 'available') where.push("COALESCE(v.is_used, 0) = 0");
    if (search) {
        where.push("CAST(v.number AS TEXT) LIKE ?");
        params.push(`%${search}%`);
    }
    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    db.get(`SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN COALESCE(is_used, 0) = 1 THEN 1 ELSE 0 END) AS used,
        SUM(CASE WHEN COALESCE(is_used, 0) = 0 THEN 1 ELSE 0 END) AS available
        FROM vouchers`, (eStats, statsRow) => {
        const stats = statsRow || { total: 0, used: 0, available: 0 };
        db.all(`SELECT v.*, s.customer_name, s.license_plate, s.service_name AS sale_service, s.price AS sale_price, s.discount AS sale_discount, s.date AS sale_date
                FROM vouchers v
                LEFT JOIN sales s ON s.id = v.sale_id
                ${whereClause}
                ORDER BY v.number ASC`, params, (err, vouchers) => {
            if (err) {
                console.error('[GET /voucher]', err);
                return res.status(500).send('Gagal memuat data voucher.');
            }
            res.render('voucher', {
                vouchers: vouchers || [],
                stats,
                voucherDiscount: VOUCHER_DISCOUNT,
                voucherCommission: getVoucherCommissionCached(),
                query: { status, search }
            });
        });
    });
});


// Routes - Expenses (Phase 4 formal: filter tanggal, search, pagination + foto + stok integrasi 5.4)
app.get('/expenses', requireAdminOrOwner, (req, res) => {
    const { from, to, search, page, limit } = req.query;
    const pageNum = Math.max(1, parseInt(page) || 1);
    const limitNum = Math.min(50, Math.max(5, parseInt(limit) || 10));
    let where = [];
    let params = [];
    if (from) { where.push("date(datetime(date, '+8 hours')) >= date(?)"); params.push(from); }
    if (to) { where.push("date(datetime(date, '+8 hours')) <= date(?)"); params.push(to); }
    if (search && String(search).trim()) {
        const s = `%${String(search).trim()}%`;
        where.push("(category LIKE ? OR description LIKE ? OR admin_name LIKE ?)");
        params.push(s, s, s);
    }
    const whereClause = where.length ? "WHERE " + where.join(" AND ") : "";
    db.all("SELECT * FROM expense_categories ORDER BY name ASC", (err, categories) => {
        db.all("SELECT * FROM inventory ORDER BY name ASC", (err, inventory) => {
            getAccountsWithSaldo(db, 'type, name ASC').then(({ accounts }) => {
                db.get(`SELECT COUNT(*) as total FROM expenses ${whereClause}`, params, (err, row) => {
                    const total = row ? row.total : 0;
                    const totalPages = Math.max(1, Math.ceil(total / limitNum));
                    const safePage = Math.min(pageNum, totalPages);
                    const offset = (safePage - 1) * limitNum;
                    db.all(`SELECT * FROM expenses ${whereClause} ORDER BY id DESC LIMIT ? OFFSET ?`, [...params, limitNum, offset], (err, expenses) => {
                        res.render('expenses', { expenses, categories, inventory, accounts, total, totalPages, currentPage: safePage, limit: limitNum, query: { from: from||'', to: to||'', search: search||'' } });
                    });
                });
            }).catch(() => res.status(500).send('DB error'));
        });
    });
});

app.post('/expenses', requireAdminOrOwner, upload.fields([{ name: 'photo', maxCount: 1 }, { name: 'photo_fallback', maxCount: 1 }]), (req, res) => {
    const { category, amount, description, stock_item_id, stock_qty, akun_kas } = req.body;
    const uploadedFile = (req.files && ((req.files['photo'] && req.files['photo'][0]) || (req.files['photo_fallback'] && req.files['photo_fallback'][0]))) || req.file || null;
    const expenseAmount = parseRupiah(amount);
    let kasAkun = akun_kas && String(akun_kas).trim() ? String(akun_kas).trim() : 'Kas Kecil';
    if (req.session.user.role !== 'owner' && kasAkun !== 'Kas Kecil') kasAkun = 'Kas Kecil';
    function cleanupExpenseFile() {
        if (uploadedFile && uploadedFile.path) {
            try { fs.unlinkSync(uploadedFile.path); } catch (e) {}
        }
    }
    if (!category) {
        cleanupExpenseFile();
        return res.status(400).send('Validasi gagal: Kategori wajib dipilih. <a href="/expenses">Kembali</a>');
    }
    if (isNaN(expenseAmount) || expenseAmount < 1000) {
        cleanupExpenseFile();
        return res.status(400).send('Validasi gagal: Nominal harus ≥ 1000 (boleh 50.000). <a href="/expenses">Kembali</a>');
    }
    const admin_name = req.session.user.username;
    const photo = uploadedFile ? '/uploads/' + uploadedFile.filename : null;
    // 5.4 integrasi stok: jika ada stock_item_id & stock_qty, update stok IN
    const needStock = stock_item_id && String(stock_item_id).trim() && stock_qty && String(stock_qty).trim();
    let stockQty = null;
    if (needStock) {
        stockQty = parseFloat(String(stock_qty).replace(',', '.'));
        if (isNaN(stockQty) || stockQty < 1) {
            cleanupExpenseFile();
            return res.status(400).send('Validasi gagal: Jumlah stok minimal 1. <a href="/expenses">Kembali</a>');
        }
    }
    // validasi akun kas ada + cek saldo Kas/Bank tidak minus
    db.all('SELECT name FROM accounts', async (e, accRows)=>{
        try {
            const akunValid = new Set((accRows||[]).map(r=>r.name));
            if(!akunValid.has(kasAkun)) kasAkun='Kas Kecil';
            const preSaldo = await getAccountSaldo(db, kasAkun);
            if (preSaldo < expenseAmount) {
                cleanupExpenseFile();
                return res.status(400).send(`Saldo ${kasAkun} tidak cukup (Rp ${preSaldo.toLocaleString('id-ID')}, perlu Rp ${expenseAmount.toLocaleString('id-ID')}). <a href="/expenses">Kembali</a>`);
            }

            let finalPhoto = photo;
            if (uploadedFile) {
                const remoteName = 'nota/' + uploadedFile.filename;
                const cloudUrl = await uploadToSupabase(uploadedFile.path, remoteName, uploadedFile.mimetype);
                if (cloudUrl) finalPhoto = cloudUrl;
            }

            await db.runTransaction(async (tx) => {
                const saldo = await getAccountSaldo(tx, kasAkun);
                if (saldo < expenseAmount) {
                    const errSaldo = new Error(`Saldo ${kasAkun} tidak cukup (Rp ${saldo.toLocaleString('id-ID')}, perlu Rp ${expenseAmount.toLocaleString('id-ID')}).`);
                    errSaldo.statusCode = 400;
                    throw errSaldo;
                }

                const txDate = getCurrentUtcSqlTimestamp();
                await tx.run(
                    `INSERT INTO expenses (category, amount, description, photo, admin_name, date) VALUES (?, ?, ?, ?, ?, ?)`,
                    [category, expenseAmount, description, finalPhoto, admin_name, txDate]
                );

                await recordDoubleEntryJournal(tx, {
                    date: txDate,
                    description: `Biaya Operasional - ${category}: ${description} ← ${kasAkun}`,
                    debitAccount: 'Biaya',
                    creditAccount: kasAkun,
                    amount: expenseAmount
                });

                if (needStock) {
                    const invRow = await tx.get("SELECT * FROM inventory WHERE id=?", [stock_item_id]);
                    if (invRow) {
                        const before = Number(invRow.stock || 0);
                        const after = before + stockQty;
                        await tx.run("UPDATE inventory SET stock=? WHERE id=?", [after, stock_item_id]);
                        await tx.run(
                            "INSERT INTO stock_history (inventory_id, item_name, type, quantity, stock_before, stock_after, admin_name, date) VALUES (?,?,?,?,?,?,?,?)",
                            [stock_item_id, invRow.name, 'in', stockQty, before, after, admin_name, txDate]
                        );
                    }
                }
            });

            try { await cloudSync.uploadDbNow(); } catch (errSync) { console.error('[Expenses] uploadDbNow error:', errSync.message); }
            res.redirect('/expenses');
        } catch (errTx) {
            cleanupExpenseFile();
            if (errTx && errTx.statusCode === 400) {
                return res.status(400).send(`${errTx.message} <a href="/expenses">Kembali</a>`);
            }
            console.error('[POST /expenses transaction error]', errTx);
            return res.status(500).send('Gagal simpan pengeluaran: ' + errTx.message + ' <a href="/expenses">Kembali</a>');
        }
    });
});

// Helpers - Inventory Usage vs Motor Count
function getCurrentUtcSqlTimestamp() {
    return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

function parseWitaInputToUtcSql(inputStr) {
    if (!inputStr || !String(inputStr).trim()) return getCurrentUtcSqlTimestamp();
    const raw = String(inputStr).trim();
    let d;
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        d = new Date(raw + 'T00:00:00+08:00');
    } else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(raw)) {
        const norm = raw.replace(' ', 'T');
        d = new Date((norm.length === 16 ? norm + ':00' : norm) + '+08:00');
    } else {
        d = new Date(raw);
    }
    if (isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 19).replace('T', ' ');
}

function countMotorsBetween(startUtc, endUtc = null, holderName = null) {
    return db.readCommitted(tx => countMotors(tx, startUtc, endUtc, holderName));
}

function evaluateAssignmentProgress(assign, itemMeta, currentMotors) {
    const qty = Math.max(0.1, Number(assign.quantity || 1));
    const unitBenchmark = itemMeta.unitBenchmark || 0;
    const effectiveTarget = unitBenchmark > 0 ? Math.round(unitBenchmark * qty) : 0;
    const earlyMinMotors = effectiveTarget > 0 ? Math.ceil(effectiveTarget * 0.8) : 0;
    const motorsPerUnitNow = Math.round((currentMotors / qty) * 10) / 10;

    let usageStatus = 'kalibrasi';
    let usagePercent = null;
    let remainingMotors = null;
    let isEarlyNow = false;

    if (effectiveTarget > 0) {
        usagePercent = Math.round((currentMotors / effectiveTarget) * 100);
        remainingMotors = Math.max(0, effectiveTarget - currentMotors);
        isEarlyNow = currentMotors < earlyMinMotors;
        if (usagePercent >= 100) usageStatus = 'melewati';
        else if (usagePercent >= 80) usageStatus = 'mendekati';
        else usageStatus = 'normal';
    }

    return {
        ...assign,
        item_name: itemMeta.name,
        unit: itemMeta.unit,
        stock: itemMeta.stock,
        quantity: qty,
        unitBenchmark,
        benchmarkSource: itemMeta.benchmarkSource,
        effectiveTarget,
        earlyMinMotors,
        currentMotors,
        motorsPerUnitNow,
        usageStatus: assign.paused ? 'paused' : usageStatus,
        usagePercent,
        remainingMotors,
        isEarlyNow
    };
}

async function computeInventoryUsageData() {
    const {items, rawAssignments, cycles, workers} = await db.readCommitted(async tx => {
        const items = await tx.all("SELECT * FROM inventory ORDER BY category ASC, name ASC");
        const rawAssignments = await readAssignments(tx,getCurrentUtcSqlTimestamp());
        const cycles = await tx.all("SELECT * FROM inventory_usage_cycles ORDER BY ended_at DESC, id DESC");
        const workers = await tx.all(`SELECT id, name, role, join_date FROM workers
            WHERE (resigned_on IS NULL OR resigned_on >= ?1) AND (join_date IS NULL OR join_date <= ?1)
            ORDER BY CASE WHEN role = 'Pencuci' THEN 1 ELSE 2 END, id ASC`, [getWitaDateStr()]);
        const pauses = await tx.all("SELECT * FROM inventory_usage_pauses WHERE cycle_id IS NOT NULL ORDER BY id DESC");
        const moves = await tx.all("SELECT * FROM inventory_handoffs WHERE cycle_id IS NOT NULL ORDER BY id DESC");
        for (const cycle of cycles) {
            cycle.pauses = pauses.filter(p => p.cycle_id === cycle.id);
            cycle.moves = moves.filter(m => m.cycle_id === cycle.id);
        }
        for (const a of rawAssignments) {
            a.currentMotors = await countAssignment(tx,a);
        }
        return {items, rawAssignments, cycles, workers};
    });

    const cyclesByInv = new Map();
    const holderCycleStats = new Map(); // key: `${invId}::${holderLower}`
    cycles.forEach((c) => {
        if (c.status === 'discarded') return;
        if (!cyclesByInv.has(c.inventory_id)) cyclesByInv.set(c.inventory_id, []);
        cyclesByInv.get(c.inventory_id).push(c);
        // Pemakaian gabungan tidak dinilai sebagai kinerja pemegang terakhir.
        if (c.moves.length) return;

        const hName = (c.holder_name || 'Outlet (Umum)').trim();
        const key = `${c.inventory_id}::${hName.toLowerCase()}`;
        if (!holderCycleStats.has(key)) {
            holderCycleStats.set(key, { count: 0, totalMotors: 0, totalQty: 0, borosCount: 0 });
        }
        const st = holderCycleStats.get(key);
        st.count += 1;
        st.totalMotors += Number(c.motors_used || 0);
        st.totalQty += Number(c.quantity || 1);
        if (c.status === 'boros') st.borosCount += 1;
    });

    const itemMetaMap = new Map();
    items.forEach((item) => {
        const itemCycles = cyclesByInv.get(item.id) || [];
        const cycleCount = itemCycles.length;
        const totalMotorsHist = itemCycles.reduce((s, c) => s + (Number(c.motors_used) || 0), 0);
        const totalQtyHist = itemCycles.reduce((s, c) => s + (Number(c.quantity) || 1), 0);
        const avgActualPerUnit = (cycleCount > 0 && totalQtyHist > 0) ? Math.round(totalMotorsHist / totalQtyHist) : 0;

        const targetManual = Math.max(0, parseInt(item.target_motors || 0, 10) || 0);
        let unitBenchmark = 0;
        let benchmarkSource = 'belum_ada';
        if (targetManual > 0) {
            unitBenchmark = targetManual;
            benchmarkSource = 'manual';
        } else if (avgActualPerUnit > 0) {
            unitBenchmark = avgActualPerUnit;
            benchmarkSource = 'kalibrasi';
        }

        itemMetaMap.set(item.id, {
            ...item,
            category: item.category || 'Bahan Habis Pakai',
            target_motors: targetManual,
            cycleCount,
            avgActualPerUnit,
            unitBenchmark,
            benchmarkSource,
            lastCycle: itemCycles[0] || null
        });
    });

    const enrichedAssignments = rawAssignments.map(a => {
        const meta = itemMetaMap.get(a.inventory_id);
        if (!meta) return null;
        return evaluateAssignmentProgress(a, meta, a.currentMotors);
    });
    const returns = enrichedAssignments.filter(a => a && (a.stored || a.pending));
    const assignments = enrichedAssignments.filter(a => a && !a.stored && !a.pending);

    const assignByInv = new Map();
    assignments.forEach((a) => {
        if (!assignByInv.has(a.inventory_id)) assignByInv.set(a.inventory_id, []);
        assignByInv.get(a.inventory_id).push(a);
    });

    const enrichedItems = items.map((item) => {
        const meta = itemMetaMap.get(item.id);
        const itemAssigns = assignByInv.get(item.id) || [];
        const totalActiveQty = itemAssigns.reduce((s, a) => s + (a.paused ? 0 : a.quantity), 0);
        const hasNearOrOver = itemAssigns.some(a => a.usageStatus === 'mendekati' || a.usageStatus === 'melewati');
        return {
            ...meta,
            active_qty: totalActiveQty,
            stored_qty: returns.reduce((s,a) => s + (a.inventory_id === item.id && a.stored ? a.quantity : 0),0),
            hasReturns: returns.some(a => a.inventory_id === item.id),
            hasTransfers: itemAssigns.some(a => a.moves.length),
            paused_qty: itemAssigns.reduce((s,a) => s + (a.paused ? a.quantity : 0), 0),
            assignments: itemAssigns,
            hasNearOrOver
        };
    });

    // Susun tabel Perbandingan Antar Pencuci (Andika vs Asai vs pencuci lainnya)
    const washerMap = new Map();
    workers.filter(w => String(w.role || '').toLowerCase() === 'pencuci').forEach(w => {
        washerMap.set(w.name.toLowerCase(), { name: w.name, join_date: w.join_date });
    });
    const washers = Array.from(washerMap.values());

    // Hitung total motor kumulatif & boros per pencuci untuk ringkasan perbandingan
    const washerTotals = {};
    await Promise.all(washers.map(async (w) => {
        const totalMotors = await countMotorsBetween('1970-01-01 00:00:00', null, w.name);
        const wAssigns = assignments.filter(a => !a.paused && a.holder_name.toLowerCase() === w.name.toLowerCase());
        const wCycles = cycles.filter(c => !c.moves.length && (c.holder_name || '').toLowerCase() === w.name.toLowerCase());
        washerTotals[w.name] = {
            totalMotors,
            activeUnits: wAssigns.reduce((s, a) => s + Number(a.quantity || 0), 0),
            activeItemsCount: wAssigns.length,
            finishedCycles: wCycles.length,
            borosCount: wCycles.filter(c => c.status === 'boros').length
        };
    }));

    const comparisonRows = enrichedItems
        .filter(it => it.category === 'Peralatan')
        .map(it => {
            const byWasher = {};
            washers.forEach(w => {
                const wKey = w.name.toLowerCase();
                const active = it.assignments.filter(a => a.holder_name.toLowerCase() === wKey);
                const st = holderCycleStats.get(`${it.id}::${wKey}`);
                const hist = st ? {
                    count: st.count,
                    avgPerUnit: st.totalQty > 0 ? Math.round(st.totalMotors / st.totalQty) : 0,
                    borosCount: st.borosCount
                } : null;
                byWasher[w.name] = { active, hist };
            });
            return { item: it, byWasher };
        });

    const cutoff30 = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
    const borosAlerts = cycles.filter(c => c.status === 'boros' && c.ended_at >= cutoff30);

    const summary = {
        totalItems: enrichedItems.length,
        activeAssignments: assignments.filter(a => !a.paused).length,
        pausedAssignments: assignments.filter(a => a.paused).length,
        calibratingItems: assignments.filter(a => a.usageStatus === 'kalibrasi').length,
        nearLimitItems: assignments.filter(a => a.usageStatus === 'mendekati' || a.usageStatus === 'melewati').length,
        borosCount30d: borosAlerts.length
    };

    return {
        inventory: enrichedItems,
        assignments,
        returns,
        cycles,
        borosAlerts,
        workers,
        washerComparison: { washers, rows: comparisonRows, totals: washerTotals },
        summary
    };
}

// Routes - Inventory (Stok + Pembagian Alat Per Pencuci + Batas Penggunaan per Motor)
app.get('/inventory', requireAdminOrOwner, async (req, res) => {
    try {
        const isOwner = req.session.user.role === 'owner';
        const usageData = await computeInventoryUsageData();
        const historyRaw = await new Promise((resolve) => {
            db.all("SELECT * FROM stock_history ORDER BY date DESC, id DESC LIMIT 30", (err, rows) => resolve(rows || []));
        });

        if (isOwner) {
            return res.render('inventory', {
                inventory: usageData.inventory,
                assignments: usageData.assignments,
                returns: usageData.returns,
                history: historyRaw,
                cycles: usageData.cycles.slice(0, 30),
                borosAlerts: usageData.borosAlerts.slice(0, 10),
                workers: usageData.workers,
                washerComparison: usageData.washerComparison,
                summary: usageData.summary
            });
        }

        // Untuk Admin: sembunyikan seluruh angka total terpakai / target / siklus motor (hanya Owner)
        const stripAssign = (a) => a ? ({
            ...a,
            moves: [],
            handoffVersion: null,
            unitBenchmark: 0,
            benchmarkSource: 'hidden',
            effectiveTarget: 0,
            earlyMinMotors: 0,
            currentMotors: null,
            motorsPerUnitNow: null,
            usageStatus: 'hidden',
            usagePercent: null,
            remainingMotors: null,
            isEarlyNow: false
        }) : null;

        const stripItem = (it) => ({
            ...it,
            target_motors: 0,
            cycleCount: 0,
            avgActualPerUnit: 0,
            unitBenchmark: 0,
            benchmarkSource: 'hidden',
            lastCycle: null,
            hasNearOrOver: false,
            assignments: (it.assignments || []).map(stripAssign)
        });

        const safeWasherTotals = {};
        Object.keys(usageData.washerComparison.totals || {}).forEach((k) => {
            const wt = usageData.washerComparison.totals[k];
            safeWasherTotals[k] = {
                totalMotors: null,
                activeUnits: wt.activeUnits,
                activeItemsCount: wt.activeItemsCount,
                finishedCycles: 0,
                borosCount: 0
            };
        });

        const safeComparison = {
            washers: usageData.washerComparison.washers,
            totals: safeWasherTotals,
            rows: (usageData.washerComparison.rows || []).map((r) => {
                const safeByW = {};
                Object.keys(r.byWasher || {}).forEach((wName) => {
                    safeByW[wName] = {
                        active: r.byWasher[wName].active.map(stripAssign),
                        hist: null
                    };
                });
                return { item: stripItem(r.item), byWasher: safeByW };
            })
        };

        res.render('inventory', {
            inventory: usageData.inventory.map(stripItem),
            assignments: usageData.assignments.map(stripAssign),
            returns: usageData.returns.map(stripAssign),
            history: historyRaw.map(h => ({ ...h, motors_at_event: null })),
            cycles: [],
            borosAlerts: [],
            workers: usageData.workers,
            washerComparison: safeComparison,
            summary: {
                totalItems: usageData.summary.totalItems,
                activeAssignments: usageData.summary.activeAssignments,
                pausedAssignments: usageData.summary.pausedAssignments,
                calibratingItems: 0,
                nearLimitItems: 0,
                borosCount30d: 0
            }
        });
    } catch (err) {
        console.error('[GET /inventory error]', err);
        res.status(500).send('Gagal memuat data inventaris: ' + err.message);
    }
});

app.post('/inventory/add', requireAdminOrOwner, (req, res) => {
    const { name, category, unit, initial_stock, min_stock, target_motors, start_now, start_date, holder_name, assign_qty } = req.body;
    if (!isValidName(name, 2)) return res.status(400).send('Validasi gagal: Nama barang min 2 karakter. <a href="/inventory">Kembali</a>');
    if (!unit) return res.status(400).send('Validasi gagal: Satuan wajib. <a href="/inventory">Kembali</a>');

    const isOwner = req.session.user.role === 'owner';
    const catVal = ['Bahan Habis Pakai', 'Peralatan'].includes(category) ? category : 'Bahan Habis Pakai';
    const initParsed = parseFloat(String(initial_stock || '0').replace(',', '.'));
    const initVal = isNaN(initParsed) || initParsed < 0 ? 0 : initParsed;
    const minS = parseFloat(String(min_stock).replace(',', '.'));
    const minVal = isNaN(minS) || minS < 0 ? 0 : minS;
    const tgtParsed = parseInt(String(target_motors || '0').trim(), 10);
    const targetVal = (!isOwner || isNaN(tgtParsed) || tgtParsed < 0) ? 0 : tgtParsed;

    const shouldStartNow = start_now === '1' || start_now === 'on' || start_now === 'true';
    const startedUtc = shouldStartNow ? parseWitaInputToUtcSql(start_date) : null;
    if (shouldStartNow && !startedUtc) {
        return res.status(400).send('Validasi gagal: Format tanggal mulai tidak valid. <a href="/inventory">Kembali</a>');
    }

    const chosenHolder = usageHolder(catVal, holder_name);
    const perHolderQtyParsed = parseFloat(String(assign_qty || '1').replace(',', '.'));
    const perHolderQty = isNaN(perHolderQtyParsed) || perHolderQtyParsed < 1 ? 1 : perHolderQtyParsed;
    const admin = req.session.user.username;
    const trimmedName = name.trim();

    db.all("SELECT name FROM workers WHERE role = 'Pencuci' AND (resigned_on IS NULL OR resigned_on >= ?) ORDER BY id ASC", [getWitaDateStr()], async (wErr, pencuciRows) => {
        let targetHolders = [];
        if (shouldStartNow) {
            if (chosenHolder === 'ALL_PENCUCI') {
                targetHolders = (pencuciRows || []).map(w => w.name);
                if (targetHolders.length === 0) targetHolders = ['Outlet (Umum)'];
            } else {
                targetHolders = [chosenHolder];
            }
        }

        const totalNeededForStart = targetHolders.length * perHolderQty;
        const deductOnStart = shouldStartNow && initVal >= totalNeededForStart && totalNeededForStart > 0;
        const finalWarehouseStock = deductOnStart ? (initVal - totalNeededForStart) : initVal;
        const totalActiveQty = shouldStartNow ? totalNeededForStart : 0;

        try {
            await db.runTransaction(async (tx) => {
                const insRes = await tx.run(
                    `INSERT INTO inventory (name, unit, stock, min_stock, category, target_motors, active_qty, active_started_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [trimmedName, unit, finalWarehouseStock, minVal, catVal, targetVal, totalActiveQty, startedUtc]
                );
                const newId = insRes.lastID;
                if (initVal > 0) {
                    await tx.run(
                        "INSERT INTO stock_history (inventory_id, item_name, type, quantity, stock_before, stock_after, admin_name, reason) VALUES (?,?,?,?,?,?,?,?)",
                        [newId, trimmedName, 'in', initVal, 0, initVal, admin, 'Stok Awal']
                    );
                }
                if (shouldStartNow) {
                    let runningStock = initVal;
                    for (const hName of targetHolders) {
                        await checkHolder(tx,hName,getWitaDateStr());
                        await tx.run(
                            `INSERT INTO inventory_active_assignments (inventory_id, holder_name, quantity, started_at, assigned_by)
                             VALUES (?, ?, ?, ?, ?)`,
                            [newId, hName, perHolderQty, startedUtc, admin]
                        );
                        if (deductOnStart) {
                            const before = runningStock;
                            const after = before - perHolderQty;
                            runningStock = after;
                            await tx.run(
                                "INSERT INTO stock_history (inventory_id, item_name, type, quantity, stock_before, stock_after, admin_name, reason, motors_at_event, holder_name) VALUES (?,?,?,?,?,?,?,?,?,?)",
                                [newId, trimmedName, 'out', perHolderQty, before, after, admin, `Mulai Dipakai (${hName})`, 0, hName]
                            );
                        }
                    }
                }
            });
            try { await cloudSync.uploadDbNow(); } catch (e) {}
            res.redirect('/inventory?success=' + encodeURIComponent(`Perlengkapan "${trimmedName}" berhasil ditambahkan.`));
        } catch (err) {
            if (err.statusCode) return res.status(err.statusCode).send(escapeHtml(err.message) + ' <a href="/inventory">Kembali</a>');
            return res.status(400).send('Validasi gagal: Nama barang sudah ada (unik). <a href="/inventory">Kembali</a>');
        }
    });
});

app.post('/inventory/edit', requireAdminOrOwner, (req, res) => {
    const { id, name, category, unit, min_stock, target_motors } = req.body;
    if (!id) return res.status(400).send('Validasi gagal: ID barang wajib. <a href="/inventory">Kembali</a>');
    if (!isValidName(name, 2)) return res.status(400).send('Validasi gagal: Nama barang min 2 karakter. <a href="/inventory">Kembali</a>');
    if (!unit) return res.status(400).send('Validasi gagal: Satuan wajib. <a href="/inventory">Kembali</a>');

    const catVal = ['Bahan Habis Pakai', 'Peralatan'].includes(category) ? category : 'Bahan Habis Pakai';
    const minS = parseFloat(String(min_stock).replace(',', '.'));
    const minVal = isNaN(minS) || minS < 0 ? 0 : minS;
    const isOwner = req.session.user.role === 'owner';

    db.get("SELECT * FROM inventory WHERE id = ?", [id], (err, row) => {
        if (err || !row) return res.status(404).send('Barang tidak ditemukan. <a href="/inventory">Kembali</a>');

        let targetVal = row.target_motors || 0;
        if (isOwner) {
            if (target_motors !== undefined && String(target_motors).trim() !== '') {
                const parsedT = parseInt(String(target_motors).trim(), 10);
                if (isNaN(parsedT) || parsedT < 0) return res.status(400).send('Validasi gagal: Target motor harus ≥ 0. <a href="/inventory">Kembali</a>');
                targetVal = parsedT;
            } else {
                targetVal = 0;
            }
        }

        db.run(
            `UPDATE inventory SET name = ?, category = ?, unit = ?, min_stock = ?, target_motors = ? WHERE id = ?
             AND (? = 'Peralatan' OR NOT EXISTS (
                SELECT 1 FROM inventory_active_assignments WHERE inventory_id = inventory.id AND holder_name <> ?
             ))`,
            [name.trim(), catVal, unit, minVal, targetVal, id, catVal, OUTLET],
            async function (updErr) {
                if (updErr) return res.status(400).send('Gagal update barang (pastikan nama unik): ' + updErr.message + ' <a href="/inventory">Kembali</a>');
                if (!this.changes) return res.status(400).send('Selesaikan pemakaian per karyawan sebelum mengubah kategori menjadi bahan habis pakai. <a href="/inventory">Kembali</a>');
                try { await cloudSync.uploadDbNow(); } catch (e) {}
                res.redirect('/inventory?success=' + encodeURIComponent(`Pengaturan "${name.trim()}" diperbarui.`));
            }
        );
    });
});

app.post('/inventory/start-use', requireAdminOrOwner, async (req, res) => {
    const { id, holder_name, quantity, use_mode, start_date, notes } = req.body;
    const qty = parseFloat(String(quantity || '1').replace(',', '.'));
    if (!id || isNaN(qty) || qty < 1) return res.status(400).send('Validasi gagal: Jumlah unit dipakai minimal 1. <a href="/inventory">Kembali</a>');

    const mode = use_mode === 'already_open' ? 'already_open' : 'from_stock';
    const startUtc = parseWitaInputToUtcSql(start_date);
    if (!startUtc) return res.status(400).send('Validasi gagal: Tanggal mulai tidak valid. <a href="/inventory">Kembali</a>');

    const admin = req.session.user.username;
    const cleanNotes = String(notes || '').trim() || null;

    try {
        const itemName = await db.runTransaction(async (tx) => {
            const row = await tx.get("SELECT * FROM inventory WHERE id = ?", [id]);
            if (!row) { const err = new Error('Barang tidak ditemukan.'); err.statusCode = 404; throw err; }
            const holder = usageHolder(row.category, holder_name);
            await checkHolder(tx,holder,getWitaDateStr());
            const existAssign = await existingAssignment(tx,row,holder,getCurrentUtcSqlTimestamp());
            if (existAssign) {
                if (existAssign.paused) throw Object.assign(new Error('Pemakaian sedang dijeda. Pilih Lanjutkan pada daftar stok untuk memakainya kembali.'), {statusCode:409});
                if (row.category !== 'Peralatan') throw Object.assign(new Error('Bahan sudah dipakai outlet. Gunakan Habis / Ganti untuk mengganti unit.'), {statusCode:400});
                const err = new Error(`"${row.name}" sudah berstatus aktif dipegang oleh ${existAssign.holder_name} (${existAssign.quantity} ${row.unit}). Klik "Habis / Ganti Baru" pada ${existAssign.holder_name} jika ingin mengganti, atau pilih pencuci lain.`);
                err.statusCode = 400;
                throw err;
            }
            if (mode === 'from_stock' && Number(row.stock || 0) < qty) {
                const err = new Error(`Validasi gagal: Stok gudang "${row.name}" tidak cukup (sisa ${row.stock} ${row.unit}). Tambah stok dahulu atau pilih "Unit Sudah Terbuka / Dipegang Sebelumnya".`);
                err.statusCode = 400;
                throw err;
            }
            const before = Number(row.stock || 0);
            const after = mode === 'from_stock' ? before - qty : before;
            await tx.run(
                `INSERT INTO inventory_active_assignments (inventory_id, holder_name, quantity, started_at, notes, assigned_by)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [id, holder, qty, startUtc, cleanNotes, admin]
            );
            await tx.run(
                "UPDATE inventory SET stock = ?, active_qty = COALESCE((SELECT SUM(quantity) FROM inventory_active_assignments WHERE inventory_id = ?), 0) WHERE id = ?",
                [after, id, id]
            );
            if (mode === 'from_stock') {
                await tx.run(
                    "INSERT INTO stock_history (inventory_id, item_name, type, quantity, stock_before, stock_after, admin_name, reason, motors_at_event, holder_name) VALUES (?,?,?,?,?,?,?,?,?,?)",
                    [id, row.name, 'out', qty, before, after, admin, `Mulai Dipakai (${holder})`, 0, holder]
                );
            }
            return `${qty} ${row.unit} "${row.name}" dicatat aktif untuk ${holder}.`;
        });
        try { await cloudSync.uploadDbNow(); } catch (e) {}
        res.redirect('/inventory?success=' + encodeURIComponent(itemName));
    } catch (err) {
        const code = err && err.statusCode ? err.statusCode : 500;
        return res.status(code).send(`${err.message} <a href="/inventory">Kembali</a>`);
    }
});

app.post('/inventory/handoff', requireOwner, async (req,res) => {
    try {
        const message = await db.runTransaction(tx =>
            handoffEquipment(tx,req.body,req.session.user,getCurrentUtcSqlTimestamp()));
        const saved = await cloudSync.uploadDbNow().catch(() => false);
        const notice = saved ? 'success=' + encodeURIComponent(message)
            : 'error=' + encodeURIComponent('Tersimpan di server. Sinkronisasi ke cloud belum terkonfirmasi.');
        const anchor = req.body.action === 'transfer' ? 'usage-' + Number(req.body.assignment_id) : 'returns';
        res.redirect('/inventory?' + notice + '#' + anchor);
    } catch (err) {
        if (!err.statusCode) console.error('[Inventory handoff]',err);
        res.status(err.statusCode || 500).send(escapeHtml(err.statusCode ? err.message : 'Penarikan gagal.') + ' <a href="/inventory">Kembali ke stok</a>');
    }
});

app.post('/inventory/usage-pause', requireAdminOrOwner, async (req, res) => {
    try {
        const name = await db.runTransaction(tx =>
            changeUsagePause(tx, req.body, req.session.user, getCurrentUtcSqlTimestamp()));
        const message = {pause:'dijeda', resume:'dilanjutkan', correct:'diperbarui waktu jedanya'}[req.body.action];
        const saved = await cloudSync.uploadDbNow().catch(() => false);
        const notice = saved ? 'success=' + encodeURIComponent(`Pemakaian ${name} ${message}. Stok gudang tetap.`)
            : 'error=' + encodeURIComponent('Perubahan tersimpan di server. Sinkronisasi ke cloud belum terkonfirmasi.');
        res.redirect('/inventory?' + notice + '#usage-' + Number(req.body.assignment_id));
    } catch (err) {
        if (!err.statusCode) console.error('[Inventory pause]',err);
        res.status(err.statusCode || 500).send(escapeHtml(err.statusCode ? err.message : 'Gagal memperbarui jeda.') + ' <a href="/inventory">Kembali ke stok</a>');
    }
});

app.post('/inventory/assign-edit', requireOwner, async (req, res) => {
    const { assignment_id, holder_name, quantity, start_date, notes } = req.body;
    if (!assignment_id) return res.status(400).send('ID pembagian wajib. <a href="/inventory">Kembali</a>');
    const qty = parseFloat(String(quantity || '1').replace(',', '.'));
    if (isNaN(qty) || qty < 1) return res.status(400).send('Validasi gagal: Jumlah minimal 1. <a href="/inventory">Kembali</a>');

    try {
        const newHolder = await db.runTransaction(async (tx) => {
            const row = await requireCurrentAssignment(tx,assignment_id,getCurrentUtcSqlTimestamp());
            const holder = usageHolder(row.category, holder_name || row.holder_name);
            await checkHolder(tx,holder,getWitaDateStr());
            const startedUtc = (start_date && String(start_date).trim())
                ? parseWitaInputToUtcSql(start_date)
                : row.started_at;
            if (!startedUtc) { const err = new Error('Validasi gagal: Format tanggal tidak valid.'); err.statusCode = 400; throw err; }
            const firstPause = await tx.get('SELECT MIN(paused_at) first FROM inventory_usage_pauses WHERE assignment_id=? AND cycle_id IS NULL',[assignment_id]);
            if (firstPause.first && startedUtc > firstPause.first) {
                throw Object.assign(new Error('Awal pemakaian tidak boleh melewati jeda pertama.'), {statusCode:400});
            }
            const cleanNotes = notes !== undefined ? (String(notes).trim() || null) : row.notes;
            const dup = holder !== row.holder_name && await existingAssignment(tx,
                {id:row.inventory_id,category:row.category},holder,getCurrentUtcSqlTimestamp(),row.id);
            if (dup) { const err = new Error(`Validasi gagal: ${holder} sudah memiliki slot aktif untuk item ini.`); err.statusCode = 400; throw err; }
            await tx.run(
                "UPDATE inventory_active_assignments SET holder_name = ?, quantity = ?, started_at = ?, notes = ? WHERE id = ?",
                [holder, qty, startedUtc, cleanNotes, assignment_id]
            );
            await tx.run(
                "UPDATE inventory SET active_qty = COALESCE((SELECT SUM(quantity) FROM inventory_active_assignments WHERE inventory_id = ?), 0) WHERE id = ?",
                [row.inventory_id, row.inventory_id]
            );
            return holder;
        });
        try { await cloudSync.uploadDbNow(); } catch (e) {}
        res.redirect('/inventory?success=' + encodeURIComponent(`Data pegangan ${newHolder} berhasil diperbarui.`));
    } catch (err) {
        const code = err && err.statusCode ? err.statusCode : 500;
        return res.status(code).send(`${err.message} <a href="/inventory">Kembali</a>`);
    }
});

app.post('/inventory/assign-delete', requireOwner, async (req, res) => {
    const { assignment_id, return_to_stock } = req.body;
    if (!assignment_id) return res.status(400).send('ID pembagian wajib. <a href="/inventory">Kembali</a>');
    const admin = req.session.user.username;
    const shouldReturn = return_to_stock === '1' || return_to_stock === 'true';

    try {
        const rowInfo = await db.runTransaction(async (tx) => {
            await requireCurrentAssignment(tx,assignment_id,getCurrentUtcSqlTimestamp());
            const row = await tx.get(
                "SELECT a.*, i.name as item_name, i.stock as cur_stock FROM inventory_active_assignments a JOIN inventory i ON i.id = a.inventory_id WHERE a.id = ?",
                [assignment_id]
            );
            if (!row) { const err = new Error('Data pembagian tidak ditemukan.'); err.statusCode = 404; throw err; }
            await tx.run("DELETE FROM inventory_active_assignments WHERE id = ?", [assignment_id]);
            if (shouldReturn) {
                const before = Number(row.cur_stock || 0);
                const after = before + Number(row.quantity || 0);
                await tx.run("UPDATE inventory SET stock = ? WHERE id = ?", [after, row.inventory_id]);
                await tx.run(
                    "INSERT INTO stock_history (inventory_id, item_name, type, quantity, stock_before, stock_after, admin_name, reason, holder_name) VALUES (?,?,?,?,?,?,?,?,?)",
                    [row.inventory_id, row.item_name, 'in', row.quantity, before, after, admin, `Batal Pembagian (${row.holder_name})`, row.holder_name]
                );
            }
            await tx.run(
                "UPDATE inventory SET active_qty = COALESCE((SELECT SUM(quantity) FROM inventory_active_assignments WHERE inventory_id = ?), 0) WHERE id = ?",
                [row.inventory_id, row.inventory_id]
            );
            return row;
        });
        try { await cloudSync.uploadDbNow(); } catch (e) {}
        res.redirect('/inventory?success=' + encodeURIComponent(`Pegangan "${rowInfo.item_name}" milik ${rowInfo.holder_name} dibatalkan.`));
    } catch (err) {
        const code = err && err.statusCode ? err.statusCode : 500;
        return res.status(code).send(`${err.message} <a href="/inventory">Kembali</a>`);
    }
});

app.post('/inventory/finish-cycle', requireAdminOrOwner, async (req, res) => {
    try {
        const { assignment_id, id, reason, notes, replace_now, replace_qty, end_date } = req.body;
        if (!assignment_id && !id) return res.status(400).send('Validasi gagal: ID pegangan wajib. <a href="/inventory">Kembali</a>');

        const usageData = await computeInventoryUsageData();
        let assign = assignment_id
            ? usageData.assignments.find(a => String(a.id) === String(assignment_id))
            : usageData.assignments.find(a => String(a.inventory_id) === String(id));
        if (!assign) {
            return res.status(404).send('Data unit aktif yang dipilih tidak ditemukan. <a href="/inventory">Kembali</a>');
        }

        const item = usageData.inventory.find(i => i.id === assign.inventory_id);
        const endedUtc = parseWitaInputToUtcSql(end_date);
        if (!endedUtc) return res.status(400).send('Validasi gagal: Format tanggal selesai tidak valid. <a href="/inventory">Kembali</a>');
        if (endedUtc < assign.started_at) {
            return res.status(400).send('Validasi gagal: Waktu selesai tidak boleh lebih awal dari waktu mulai dipakai. <a href="/inventory">Kembali</a>');
        }

        const shouldReplace = replace_now === '1' || replace_now === 'on' || replace_now === 'true';
        const repQty = shouldReplace ? parseFloat(String(replace_qty || assign.quantity || '1').replace(',', '.')) : 0;
        if (shouldReplace && (isNaN(repQty) || repQty < 1)) {
            return res.status(400).send('Validasi gagal: Jumlah unit pengganti minimal 1. <a href="/inventory">Kembali</a>');
        }

        if (assign.paused) return res.status(409).send('Lanjutkan pemakaian dahulu. <a href="/inventory">Kembali</a>');
        if ((req.body.pause_version || '0') !== assign.pauseVersion) {
            return res.status(409).send('Riwayat jeda berubah. <a href="/inventory">Muat ulang stok</a>');
        }
        const motorsUsed = await db.readCommitted(tx => countAssignment(tx,assign,endedUtc));
        const motorsPerUnit = Math.round((motorsUsed / assign.quantity) * 10) / 10;
        const expected = assign.effectiveTarget;

        const cycleStatus = cycleStatusFor(motorsUsed, expected);

        const cleanReason = String(reason || '').trim();
        const cleanNotes = String(notes || '').trim();
        const isOwner = req.session.user.role === 'owner';

        if (cycleStatus === 'boros' && !cleanReason) {
            const errMsg = isOwner
                ? `⚠️ Peringatan Terlalu Cepat: Pemakaian "${item.name}" (${assign.holder_name}) baru mencapai ${motorsUsed}/${expected} motor. Wajib memilih Alasan penggantian lebih awal. <a href="/inventory">Kembali</a>`
                : 'Validasi gagal: Wajib memilih alasan penggantian perlengkapan. <a href="/inventory">Kembali</a>';
            return res.status(400).send(errMsg);
        }
        if (cycleStatus === 'boros' && cleanReason === 'Lainnya' && cleanNotes.length < 3) {
            return res.status(400).send('Validasi gagal: Jika memilih alasan "Lainnya", mohon isi catatan singkat. <a href="/inventory">Kembali</a>');
        }

        const finalReason = cleanReason || 'Habis / Aus Wajar';
        const admin = req.session.user.username;

        await db.runTransaction(async (tx) => {
            const freshAssign = await requireCurrentAssignment(tx,assign.id,getCurrentUtcSqlTimestamp(),true);
            if (freshAssign.started_at !== assign.started_at || freshAssign.holder_name !== assign.holder_name ||
                freshAssign.quantity !== assign.quantity || (req.body.started_at && req.body.started_at !== freshAssign.started_at)) {
                throw Object.assign(new Error('Pemakaian sudah berubah. Muat ulang stok sebelum mengganti unit.'), {statusCode:409});
            }
            const freshInv = await tx.get("SELECT * FROM inventory WHERE id = ?", [item.id]);
            if (!freshInv) {
                const err = new Error('Data perlengkapan tidak ditemukan.');
                err.statusCode = 404;
                throw err;
            }
            if (shouldReplace && Number(freshInv.stock || 0) < repQty) {
                const err = new Error(`Validasi gagal: Stok gudang "${freshInv.name}" tidak cukup untuk ambil unit pengganti (sisa ${freshInv.stock} ${freshInv.unit}). Silakan matikan opsi "Langsung ambil unit pengganti" atau tambah stok terlebih dahulu.`);
                err.statusCode = 400;
                throw err;
            }

            const cycle = await tx.run(
                `INSERT INTO inventory_usage_cycles (inventory_id, item_name, holder_name, quantity, started_at, ended_at, motors_used, motors_per_unit, target_expected, status, reason, notes, recorded_by)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [freshInv.id, freshInv.name, assign.holder_name, assign.quantity, assign.started_at, endedUtc, motorsUsed, motorsPerUnit, expected, cycleStatus, finalReason, cleanNotes || null, admin]
            );
            await archiveUsagePauses(tx, assign.id, cycle.lastID, endedUtc, assign.pauseVersion);
            if (shouldReplace) {
                const before = Number(freshInv.stock || 0);
                const after = before - repQty;
                const histReason = `Ganti Baru [${assign.holder_name}] (${finalReason}${cleanNotes ? ': ' + cleanNotes : ''})`;
                await tx.run(
                    "UPDATE inventory_active_assignments SET quantity = ?, started_at = ? WHERE id = ?",
                    [repQty, endedUtc, assign.id]
                );
                await tx.run(
                    "UPDATE inventory SET stock = ?, active_qty = COALESCE((SELECT SUM(quantity) FROM inventory_active_assignments WHERE inventory_id = ?), 0) WHERE id = ?",
                    [after, freshInv.id, freshInv.id]
                );
                await tx.run(
                    "INSERT INTO stock_history (inventory_id, item_name, type, quantity, stock_before, stock_after, admin_name, reason, motors_at_event, holder_name) VALUES (?,?,?,?,?,?,?,?,?,?)",
                    [freshInv.id, freshInv.name, 'out', repQty, before, after, admin, histReason, motorsUsed, assign.holder_name]
                );
            } else {
                await tx.run("DELETE FROM inventory_active_assignments WHERE id = ?", [assign.id]);
                await tx.run(
                    "UPDATE inventory SET active_qty = COALESCE((SELECT SUM(quantity) FROM inventory_active_assignments WHERE inventory_id = ?), 0) WHERE id = ?",
                    [freshInv.id, freshInv.id]
                );
            }
        });

        try { await cloudSync.uploadDbNow(); } catch (e) {}
        const msgText = !isOwner
            ? `Penggantian "${item.name}" (${assign.holder_name}) berhasil dicatat.`
            : cycleStatus === 'boros'
                ? `Siklus "${item.name}" (${assign.holder_name}) selesai di ${motorsUsed}/${expected} motor (Indikasi Boros dicatat: ${finalReason}).`
                : cycleStatus === 'kalibrasi'
                    ? `Kalibrasi awal "${item.name}" (${assign.holder_name}) selesai: tercatat ${motorsUsed} motor (${motorsPerUnit} motor/unit)!`
                    : `Siklus "${item.name}" (${assign.holder_name}) selesai di ${motorsUsed}/${expected} motor.`;
        res.redirect('/inventory?success=' + encodeURIComponent(msgText));
    } catch (err) {
        if (err && err.statusCode) {
            return res.status(err.statusCode).send(`${err.message} <a href="/inventory">Kembali</a>`);
        }
        console.error('[POST /inventory/finish-cycle error]', err);
        res.status(500).send('Gagal menyelesaikan siklus: ' + err.message + ' <a href="/inventory">Kembali</a>');
    }
});

app.post('/inventory/cycle/delete', requireOwner, (req, res) => {
    const { cycle_id } = req.body;
    if (!cycle_id) return res.status(400).send('ID siklus wajib. <a href="/inventory">Kembali</a>');
    db.run("DELETE FROM inventory_usage_cycles WHERE id = ?", [cycle_id], async function (err) {
        if (err) return res.status(500).send('Gagal hapus riwayat siklus: ' + err.message);
        try { await cloudSync.uploadDbNow(); } catch (e) {}
        res.redirect('/inventory?success=' + encodeURIComponent('Riwayat siklus pemakaian berhasil dihapus.'));
    });
});

app.post('/inventory/delete', requireAdminOrOwner, async (req, res) => {
    const { id } = req.body;
    if (!id) return res.status(400).send('Validasi gagal: ID barang wajib. <a href="/inventory">Kembali</a>');
    try {
        await db.runTransaction(async (tx) => {
            const exists = await tx.get("SELECT id FROM inventory WHERE id = ?", [id]);
            if (!exists) { const err = new Error('Barang tidak ditemukan.'); err.statusCode = 404; throw err; }
            const rows = await readAssignments(tx,getCurrentUtcSqlTimestamp());
            if (rows.some(a => a.inventory_id === Number(id) && (a.pending || a.moves.length))) {
                throw Object.assign(new Error('Selesaikan penarikan atau pemakaian barang bekas dahulu.'),{statusCode:409});
            }
            await tx.run("DELETE FROM inventory_active_assignments WHERE inventory_id = ?", [id]);
            await tx.run("DELETE FROM inventory_usage_cycles WHERE inventory_id = ?", [id]);
            await tx.run("UPDATE stock_history SET inventory_id = NULL WHERE inventory_id = ?", [id]);
            await tx.run("DELETE FROM inventory WHERE id = ?", [id]);
        });
        try { await cloudSync.uploadDbNow(); } catch (e) {}
        res.redirect('/inventory?success=' + encodeURIComponent('Item perlengkapan dihapus.'));
    } catch (err) {
        const code = err && err.statusCode ? err.statusCode : 500;
        return res.status(code).send(`${err.message} <a href="/inventory">Kembali</a>`);
    }
});

app.post('/inventory/update', requireAdminOrOwner, async (req, res) => {
    const { id, type, quantity, reason } = req.body; // type: 'in' or 'out'
    const qty = parseFloat(String(quantity).replace(',', '.'));
    if (!id || isNaN(qty) || qty < 1) return res.status(400).send('Validasi gagal: Jumlah minimal 1 unit. <a href="/inventory">Kembali</a>');
    if (!['in','out'].includes(type)) return res.status(400).send('Validasi gagal: Tipe harus in/out. <a href="/inventory">Kembali</a>');
    const admin = req.session.user.username;
    const cleanReason = String(reason || '').trim() || (type === 'in' ? 'Restock Gudang' : 'Keluar Gudang');
    try {
        const info = await db.runTransaction(async (tx) => {
            const row = await tx.get("SELECT * FROM inventory WHERE id = ?", [id]);
            if (!row) { const err = new Error('Barang tidak ditemukan.'); err.statusCode = 400; throw err; }
            const before = Number(row.stock || 0);
            const after = type === 'in' ? before + qty : before - qty;
            if (type === 'out' && before < qty) {
                const err = new Error(`Validasi gagal: Stok tidak cukup (sisa ${before}).`);
                err.statusCode = 400;
                throw err;
            }
            await tx.run("UPDATE inventory SET stock = ? WHERE id = ?", [after, id]);
            await tx.run(
                "INSERT INTO stock_history (inventory_id, item_name, type, quantity, stock_before, stock_after, admin_name, reason) VALUES (?,?,?,?,?,?,?,?)",
                [id, row.name, type, qty, before, after, admin, cleanReason]
            );
            return `Stok "${row.name}" diperbarui (${before} → ${after}).`;
        });
        try { await cloudSync.uploadDbNow(); } catch (e) {}
        res.redirect('/inventory?success=' + encodeURIComponent(info));
    } catch (err) {
        const code = err && err.statusCode ? err.statusCode : 500;
        return res.status(code).send(`${err.message} <a href="/inventory">Kembali</a>`);
    }
});

// Routes - Master Data (Owner Only) - Kelola Karyawan, Layanan, Kategori, & Akun Login Pengguna
function renderMaster(res, error = null, success = null) {
    db.all("SELECT * FROM services ORDER BY isActive DESC, price ASC, name ASC", (err, services) => {
        db.all("SELECT * FROM workers ORDER BY CASE WHEN role='Admin' THEN 1 ELSE 2 END, id ASC", (err, workers) => {
            db.all("SELECT * FROM expense_categories ORDER BY name ASC", (err, expense_categories) => {
                db.all("SELECT id, username, role FROM users ORDER BY id ASC", (err, users) => {
                    db.all("SELECT key, value FROM settings", (err, setRows) => {
                        const settingsMap = {};
                        (setRows || []).forEach(r => settingsMap[r.key] = r.value);

                        const shopName = settingsMap.shop_name || 'Prime Motowash';
                        let rawSlogan = settingsMap.shop_slogan || '';
                        if (rawSlogan.includes('Professional Motor')) rawSlogan = '';
                        const shopSlogan = rawSlogan;
                        const shopAddress = settingsMap.shop_address || '';
                        const shopPhone = settingsMap.shop_phone || '';
                        const receiptFooter = settingsMap.receipt_footer || 'Terima kasih atas kunjungan Anda';
                        const receiptFeedback = settingsMap.receipt_feedback || 'Jika ada saran dan kritik silahkan hubungi 082187777080';
                        const receiptNumberFormat = settingsMap.receipt_number_format || 'daily';
                        const receiptShowLogo = settingsMap.receipt_show_logo !== '0';
                        const receiptShowQr = settingsMap.receipt_show_qr !== '0';
                        const shopLogo = settingsMap.shop_logo || '/img/logo.png';

                        const telegramBotToken = settingsMap.telegram_bot_token || (process.env.TELEGRAM_BOT_TOKEN || '');
                        const telegramChatId = settingsMap.telegram_chat_id || (process.env.TELEGRAM_CHAT_ID || '');
                        const telegramAutoSend = settingsMap.telegram_auto_send !== '0';
                        const telegramAutoSendTime = settingsMap.telegram_auto_send_time || '20:00';
                        const telegramTimezone = settingsMap.telegram_timezone || 'Asia/Makassar';
                        const telegramLastReportDate = settingsMap.telegram_last_auto_report_date || '';
                        const fullAttendanceBonus = parseInt(settingsMap.full_attendance_bonus || '150000', 10);
                        const fullAttendanceBonusEnabled = settingsMap.full_attendance_bonus_enabled === '1';
                        const adminContentCommission = parseInt(settingsMap.admin_content_commission || '10000', 10);
                        const parsedVoucherCommission = parseRupiah(settingsMap.voucher_commission);
                        const voucherCommission = (parsedVoucherCommission === null || isNaN(parsedVoucherCommission)) ? VOUCHER_COMMISSION : parsedVoucherCommission;
                        const lateFineEnabled = settingsMap.late_fine_enabled !== '0';
                        const lateFineStartDate = settingsMap.late_fine_start_date || '2026-12-01';
                        const workStartTime = settingsMap.work_start_time || '07:30';
                        const lateGraceTime = settingsMap.late_grace_time || '07:35';
                        const lateFineStepMinutes = Math.max(1, parseInt(settingsMap.late_fine_step_minutes || '5', 10) || 5);
                        const lateFineAmount = Math.max(0, parseInt(settingsMap.late_fine_amount || '2000', 10) || 0);
                        const outletLatitude = settingsMap.outlet_latitude || '-5.149285';
                        const outletLongitude = settingsMap.outlet_longitude || '119.429529';
                        const outletRadiusMeters = parseInt(settingsMap.outlet_radius_meters || '100', 10);
                        const outletAddress = settingsMap.outlet_address || 'Jalan Monginsidi Baru, Green City, Rappocini, Makassar';

                        let dbSizeStr = '94 KB';
                        const dbPath = path.resolve(__dirname, 'data', 'pos.db');
                        if (fs.existsSync(dbPath)) {
                            const stat = fs.statSync(dbPath);
                            dbSizeStr = (stat.size / 1024).toFixed(1) + ' KB';
                        }

                        db.get("SELECT COUNT(*) AS total, SUM(CASE WHEN is_used=1 THEN 1 ELSE 0 END) AS used FROM vouchers", (errV, vRow) => {
                        const voucherTotal = Number((vRow && vRow.total) || VOUCHER_MAX_NUMBER);
                        const voucherUsed = Number((vRow && vRow.used) || 0);

                        res.render('master', {
                            services: services || [],
                            workers: workers || [],
                            expense_categories: expense_categories || [],
                            users: users || [],
                            shopName,
                            shopSlogan,
                            shopAddress,
                            shopPhone,
                            receiptFooter,
                            receiptFeedback,
                            receiptNumberFormat,
                            receiptShowLogo,
                            receiptShowQr,
                            shopLogo,
                            telegramBotToken,
                            telegramChatId,
                            telegramAutoSend,
                            telegramAutoSendTime,
                            telegramTimezone,
                            telegramLastReportDate,
                            fullAttendanceBonus,
                            fullAttendanceBonusEnabled,
                            adminContentCommission,
                            lateFineEnabled,
                            lateFineStartDate,
                            workStartTime,
                            lateGraceTime,
                            lateFineStepMinutes,
                            lateFineAmount,
                            outletLatitude,
                            outletLongitude,
                            outletRadiusMeters,
                            outletAddress,
                            dbSizeStr,
                            voucherStats: {
                                total: voucherTotal,
                                used: voucherUsed,
                                available: Math.max(0, voucherTotal - voucherUsed)
                            },
                            voucherDiscount: VOUCHER_DISCOUNT,
                            voucherCommission,
                            error,
                            success
                        });
                        });
                    });
                });
            });
        });
    });
}

app.get('/master', requireOwner, (req, res) => {
    renderMaster(res);
});

app.get('/master/backup/download', requireOwner, (req, res) => {
    const dbPath = path.resolve(__dirname, 'data', 'pos.db');
    if (!fs.existsSync(dbPath)) {
        return res.status(404).send('File pos.db belum ditemukan di server. <a href="/master">Kembali</a>');
    }
    const todayStr = getWitaDateStr();
    res.download(dbPath, `pos_backup_${todayStr}.db`);
});

app.post('/master/reset-transactions', requireOwner, (req, res) => {
    const { owner_password } = req.body;
    const currentUsername = req.session.user ? req.session.user.username : 'owner';

    db.get("SELECT password FROM users WHERE username = ?", [currentUsername], (errUser, userRow) => {
        if (errUser || !userRow || !bcrypt.compareSync(owner_password || '', userRow.password)) {
            return renderMaster(res, 'Validasi gagal: Kata sandi Owner salah. Reset data dibatalkan.');
        }

        db.serialize(() => {
            const backupDir = path.resolve(__dirname, 'backups');
            if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
            const backupPath = path.join(backupDir, `pos_before_reset_${Date.now()}.db`);
            const currentDbPath = path.resolve(__dirname, 'data', 'pos.db');
            if (fs.existsSync(currentDbPath)) {
                try { fs.copyFileSync(currentDbPath, backupPath); } catch (e) {}
            }

            db.run("DELETE FROM sales");
            db.run("DELETE FROM wash_orders");
            db.run("DELETE FROM sale_commissions");
            db.run("DELETE FROM expenses");
            db.run("DROP TRIGGER IF EXISTS no_delete_journal");
            db.run("DELETE FROM journals");
            db.run("CREATE TRIGGER IF NOT EXISTS no_delete_journal BEFORE DELETE ON journals BEGIN SELECT RAISE(ABORT, 'Jurnal tidak boleh dihapus - gunakan reversal'); END;");
            db.run("DELETE FROM payroll_records");
            db.run("DELETE FROM content_commissions");
            db.run("DELETE FROM attendance");
            db.run("DELETE FROM stock_history");
            db.run("DELETE FROM inventory_usage_pauses");
            db.run("DELETE FROM inventory_handoffs");
            db.run("DELETE FROM inventory_active_assignments");
            db.run("DELETE FROM inventory_usage_cycles");
            db.run("UPDATE inventory SET stock = 0, active_qty = 0, active_started_at = NULL");
            db.run("DELETE FROM sqlite_sequence WHERE name IN ('sales', 'sale_commissions', 'expenses', 'journals', 'payroll_records', 'content_commissions', 'attendance', 'stock_history', 'inventory_active_assignments', 'inventory_usage_cycles')");
            db.run("VACUUM", async () => {
                try {
                    await cloudSync.uploadDbNow();
                    console.log('[Reset] Data transaksi berhasil dibersihkan dan pos.db telah disinkronkan ke Supabase Cloud.');
                } catch (e) {
                    console.error('[Reset Error uploadDbNow]', e.message);
                }
                renderMaster(res, null, 'Semua riwayat transaksi berhasil di-reset! Database kini bersih dan siap untuk pengujian ulang.');
            });
        });
    });
});

app.post('/master/services/add', requireOwner, (req, res) => {
    const { name, price, commission, is_addon } = req.body;
    const p = parseRupiah(price);
    const c = (commission !== undefined && commission !== null && String(commission).trim() !== '') ? parseRupiah(commission) : 0;
    if (!isValidName(name,2)) {
        return renderMaster(res, 'Validasi gagal: Nama layanan min 2 karakter, max 50.');
    }
    if (isNaN(p) || p < 1000) {
        return renderMaster(res, 'Validasi gagal: Harga harus angka ≥ 1.000 (contoh: 15.000 atau 15000).');
    }
    const finalComm = isNaN(c) || c < 0 ? 0 : c;
    const isAddonVal = (is_addon === '1' || is_addon === '0')
        ? Number(is_addon)
        : (ADDON_SERVICE_RE.test(name.trim()) ? 1 : 0);
    db.run("INSERT INTO services (name, price, category, isActive, commission, is_addon) VALUES (?, ?, 'Motor Kecil', 1, ?, ?)", [name.trim(), p, finalComm, isAddonVal], async (err) => {
        if (err) {
            return renderMaster(res, 'Validasi gagal: Nama layanan sudah ada (unik).');
        }
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
        res.redirect('/master');
    });
});

app.post('/master/services/update', requireOwner, (req, res) => {
    const { id, name, price, commission, is_addon } = req.body;
    const p = parseRupiah(price);
    const c = (commission !== undefined && commission !== null && String(commission).trim() !== '') ? parseRupiah(commission) : 0;
    if (!id || !isValidName(name,2)) {
        return renderMaster(res, 'Validasi gagal: Nama layanan min 2 karakter.');
    }
    if (isNaN(p) || p < 1000) {
        return renderMaster(res, 'Validasi gagal: Harga harus ≥ 1.000 (boleh 15.000).');
    }
    const finalComm = isNaN(c) || c < 0 ? 0 : c;
    const isAddonParam = (is_addon === '1' || is_addon === '0') ? Number(is_addon) : null;
    db.get("SELECT id FROM services WHERE name=? AND id != ?", [name.trim(), id], (e,row)=>{
        if (row) {
            return renderMaster(res, 'Validasi gagal: Nama layanan sudah dipakai layanan lain.');
        }
        db.run("UPDATE services SET name = ?, price = ?, commission = ?, is_addon = COALESCE(?, is_addon) WHERE id = ?", [name.trim(), p, finalComm, isAddonParam, id], async () => {
            try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
            res.redirect('/master');
        });
    });
});

app.post('/master/services/delete', requireOwner, (req, res) => {
    const { id } = req.body;
    db.run("DELETE FROM services WHERE id = ?", [id], async () => {
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
        res.redirect('/master');
    });
});

app.post('/master/services/toggle', requireOwner, (req, res) => {
    const { id } = req.body;
    db.run("UPDATE services SET isActive = CASE WHEN isActive = 1 THEN 0 ELSE 1 END WHERE id = ?", [id], async () => {
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
        res.redirect('/master');
    });
});

app.post('/master/workers/add', requireOwner, (req, res) => {
    const { name, join_date, daily_salary, phone, role, bonus_rajin, bonus_enabled, off_day } = req.body;
    if (!isValidName(name, 2)) {
        return renderMaster(res, 'Validasi gagal: Nama karyawan min 2 karakter.');
    }
    const finalJoinDate = join_date && join_date.trim() ? join_date.trim() : getWitaTime().toISOString().slice(0, 10);
    const parsedDailySalary = parseRupiah(daily_salary || 0);
    const parsedBonusRajin = (bonus_rajin !== undefined && bonus_rajin !== '') ? parseRupiah(bonus_rajin) : 150000;
    const bonusEnabledVal = (bonus_enabled === '1' || bonus_enabled === 'on') ? 1 : 0;
    const cleanPhone = phone ? phone.trim() : '';
    const cleanRole = (role === 'Admin' || role === 'admin') ? 'Admin' : 'Pencuci';
    const cleanOffDay = normalizeOffDay(off_day);

    db.run("INSERT INTO workers (name, join_date, daily_salary, phone, role, bonus_rajin, bonus_enabled, off_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [name.trim(), finalJoinDate, parsedDailySalary, cleanPhone, cleanRole, parsedBonusRajin, bonusEnabledVal, cleanOffDay], async (err) => {
        if (err) {
            return renderMaster(res, 'Validasi gagal: Nama karyawan sudah ada (unik).');
        }
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
        res.redirect('/master');
    });
});

app.post('/master/workers/update', requireOwner, async (req, res) => {
    const { id, name, join_date, daily_salary, phone, role, bonus_rajin, bonus_enabled, off_day } = req.body;
    if (!id || !isValidName(name, 2)) {
        return renderMaster(res, 'Validasi gagal: ID atau nama karyawan tidak valid.');
    }
    const newName = name.trim();
    const parsedDailySalary = parseRupiah(daily_salary || 0);
    const finalDailySalary = isNaN(parsedDailySalary) || parsedDailySalary < 0 ? 0 : parsedDailySalary;
    const parsedBonusRajin = (bonus_rajin !== undefined && bonus_rajin !== '') ? parseRupiah(bonus_rajin) : 150000;
    const finalBonusRajin = isNaN(parsedBonusRajin) || parsedBonusRajin < 0 ? 0 : parsedBonusRajin;
    const bonusEnabledVal = (bonus_enabled === '1' || bonus_enabled === 'on') ? 1 : 0;
    const cleanPhone = phone ? phone.trim() : '';
    const cleanRole = (role === 'Admin' || role === 'admin') ? 'Admin' : 'Pencuci';
    const cleanOffDay = normalizeOffDay(off_day);

    try {
        await db.runTransaction(async (tx) => {
            const oldWorker = await tx.get("SELECT * FROM workers WHERE id = ?", [id]);
            if (!oldWorker) { const err = new Error('Data karyawan tidak ditemukan.'); err.statusCode = 404; throw err; }
            const dup = await tx.get("SELECT id FROM workers WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND id != ?", [newName, id]);
            if (dup) { const err = new Error('Validasi gagal: Nama karyawan sudah digunakan oleh karyawan lain.'); err.statusCode = 400; throw err; }
            const finalJoinDate = (join_date && String(join_date).trim()) ? String(join_date).trim() : (oldWorker.join_date || getWitaDateStr());
            const endDate = req.body.employment_status === 'active' ? null
                : req.body.employment_status === 'resigned' ? req.body.resigned_on : oldWorker.resigned_on;
            if (req.body.employment_status === 'resigned' && !endDate) throw new Error('Isi hari terakhir kerja.');
            await checkEndDate(tx, oldWorker, finalJoinDate, endDate, getWitaDateStr());
            await tx.run(
                "UPDATE workers SET name = ?, join_date = ?, daily_salary = ?, phone = ?, role = ?, bonus_rajin = ?, bonus_enabled = ?, off_day = ?, resigned_on = ? WHERE id = ?",
                [newName, finalJoinDate, finalDailySalary, cleanPhone, cleanRole, finalBonusRajin, bonusEnabledVal, cleanOffDay, endDate, id]
            );

            const oldName = String(oldWorker.name || '').trim();
            if (oldName && oldName !== newName) {
                await tx.run("UPDATE sale_commissions SET worker_name = ? WHERE LOWER(TRIM(worker_name)) = LOWER(TRIM(?))", [newName, oldName]);
                await tx.run("UPDATE content_commissions SET worker_name = ? WHERE LOWER(TRIM(worker_name)) = LOWER(TRIM(?))", [newName, oldName]);
                await tx.run("UPDATE attendance SET worker_name = ? WHERE LOWER(TRIM(worker_name)) = LOWER(TRIM(?))", [newName, oldName]);
                await tx.run("UPDATE payroll_records SET worker_name = ? WHERE LOWER(TRIM(worker_name)) = LOWER(TRIM(?))", [newName, oldName]);
                await tx.run("UPDATE inventory_active_assignments SET holder_name = ? WHERE LOWER(TRIM(holder_name)) = LOWER(TRIM(?))", [newName, oldName]);
                await tx.run("UPDATE inventory_usage_cycles SET holder_name = ? WHERE LOWER(TRIM(holder_name)) = LOWER(TRIM(?))", [newName, oldName]);
                await tx.run("UPDATE stock_history SET holder_name = ? WHERE LOWER(TRIM(holder_name)) = LOWER(TRIM(?))", [newName, oldName]);
                const salesRows = await tx.all("SELECT id, worker_name FROM sales WHERE worker_name LIKE ?", [`%${oldName}%`]);
                const oldLower = oldName.toLowerCase();
                for (const sr of salesRows) {
                    const tokens = String(sr.worker_name || '').split(',').map(t => t.trim()).filter(Boolean);
                    if (tokens.some(t => t.toLowerCase() === oldLower)) {
                        const updated = tokens.map(t => (t.toLowerCase() === oldLower ? newName : t)).join(', ');
                        await tx.run("UPDATE sales SET worker_name = ? WHERE id = ?", [updated, sr.id]);
                    }
                }
            }
        });
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
        res.redirect('/master');
    } catch (err) {
        return renderMaster(res, err.message);
    }
});

app.post('/master/workers/set-off-day', requireOwner, (req, res) => {
    const workerId = parseInt(req.body.id, 10);
    const cleanOffDay = normalizeOffDay(req.body.off_day);
    if (isNaN(workerId)) return res.redirect('/master');
    db.get("SELECT name FROM workers WHERE id = ?", [workerId], (err, wRow) => {
        const wName = wRow ? wRow.name : 'Karyawan';
        db.run("UPDATE workers SET off_day = ? WHERE id = ?", [cleanOffDay, workerId], async () => {
            try { await cloudSync.uploadDbNow(); } catch (e) {}
            const msg = `Jadwal Hari Off ${wName} diatur ke: ${cleanOffDay || 'Fleksibel (1x/minggu)'}.`;
            res.redirect('/master?success=' + encodeURIComponent(msg));
        });
    });
});

app.post('/master/workers/toggle-bonus', requireOwner, (req, res) => {
    const workerId = parseInt(req.body.id, 10);
    const enabledVal = req.body.enabled === '1' ? 1 : 0;
    if (isNaN(workerId)) return res.redirect('/master');
    db.run("UPDATE workers SET bonus_enabled = ? WHERE id = ?", [enabledVal, workerId], async () => {
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
        res.redirect('/master');
    });
});

app.post('/master/workers/delete', requireOwner, (req, res) => {
    const { id } = req.body;
    db.run(`DELETE FROM workers WHERE id=? AND NOT EXISTS (
        SELECT 1 FROM inventory_active_assignments a WHERE LOWER(TRIM(a.holder_name))=LOWER(TRIM(workers.name))
    )`, [id], async function(err) {
        if (err || !this.changes) return renderMaster(res,'Karyawan masih memiliki riwayat pegangan. Gunakan status Resign agar riwayat tetap tersimpan.');
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
        res.redirect('/master');
    });
});

app.post('/master/expense-categories/add', requireOwner, (req, res) => {
    const { name } = req.body;
    if (!isValidName(name,2)) {
        return renderMaster(res, 'Validasi gagal: Nama kategori min 2 karakter.');
    }
    db.run("INSERT INTO expense_categories (name) VALUES (?)", [name.trim()], async (err) => {
        if (err) {
            return renderMaster(res, 'Validasi gagal: Kategori sudah ada (unik).');
        }
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
        res.redirect('/master');
    });
});

app.post('/master/expense-categories/delete', requireOwner, (req, res) => {
    const { id } = req.body;
    db.run("DELETE FROM expense_categories WHERE id = ?", [id], async () => {
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
        res.redirect('/master');
    });
});

// --- Master User (Kelola Akun Login Kasir & Owner) ---
app.post('/master/users/add', requireOwner, (req, res) => {
    const { username, password, role } = req.body;
    if (!username || username.trim().length < 3) {
        return renderMaster(res, 'Validasi gagal: Username minimal 3 karakter.');
    }
    const cleanUsername = username.trim().toLowerCase();
    if (!/^[a-zA-Z0-9_]{3,30}$/.test(cleanUsername)) {
        return renderMaster(res, 'Validasi gagal: Username hanya boleh huruf, angka, dan underscore (_), tanpa spasi.');
    }
    if (!password || password.length < 4) {
        return renderMaster(res, 'Validasi gagal: Password minimal 4 karakter.');
    }
    const cleanRole = ['owner', 'admin', 'karyawan'].includes(role) ? role : 'karyawan';
    const hash = bcrypt.hashSync(password, 10);
    db.run("INSERT INTO users (username, password, role) VALUES (?, ?, ?)", [cleanUsername, hash, cleanRole], async (err) => {
        if (err) {
            return renderMaster(res, `Validasi gagal: Username "${cleanUsername}" sudah digunakan.`);
        }
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
        res.redirect('/master');
    });
});

app.post('/master/users/delete', requireOwner, (req, res) => {
    const targetId = parseInt(req.body.id);
    if (isNaN(targetId)) return res.redirect('/master');
    if (targetId === req.session.user.id) {
        return renderMaster(res, 'Validasi gagal: Tidak dapat menghapus akun yang sedang Anda gunakan.');
    }
    db.get("SELECT * FROM users WHERE id = ?", [targetId], (err, targetUser) => {
        if (!targetUser) return res.redirect('/master');
        if (targetUser.username === 'owner') {
            return renderMaster(res, 'Validasi gagal: Akun utama "owner" tidak dapat dihapus.');
        }
        db.run("DELETE FROM users WHERE id = ?", [targetId], async (err) => {
            if (err) return renderMaster(res, 'Gagal menghapus akun: ' + err.message);
            try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
            res.redirect('/master');
        });
    });
});

app.post('/master/users/reset-password', requireOwner, (req, res) => {
    const { id, new_password } = req.body;
    const targetId = parseInt(id);
    if (isNaN(targetId)) return res.redirect('/master');
    if (!new_password || new_password.length < 4) {
        return renderMaster(res, 'Validasi gagal: Password baru minimal 4 karakter.');
    }
    const hash = bcrypt.hashSync(new_password, 10);
    db.run("UPDATE users SET password = ? WHERE id = ?", [hash, targetId], async (err) => {
        if (err) return renderMaster(res, 'Gagal mengganti password: ' + err.message);
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
        res.redirect('/master');
    });
});

app.post('/master/users/update-role', requireOwner, (req, res) => {
    const { id, role } = req.body;
    const targetId = parseInt(id);
    if (isNaN(targetId)) return res.redirect('/master');
    if (!['owner', 'admin', 'karyawan'].includes(role)) {
        return renderMaster(res, 'Validasi gagal: Role tidak valid.');
    }
    db.get("SELECT * FROM users WHERE id = ?", [targetId], (err, targetUser) => {
        if (!targetUser) return res.redirect('/master');
        if (targetUser.username === 'owner' && role !== 'owner') {
            return renderMaster(res, 'Validasi gagal: Role akun utama "owner" tidak dapat diubah.');
        }
        db.run("UPDATE users SET role = ? WHERE id = ?", [role, targetId], async (err) => {
            if (err) return renderMaster(res, 'Gagal mengubah role: ' + err.message);
            try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
            res.redirect('/master');
        });
    });
});

// --- Pengaturan Profil Usaha & Kustomisasi Header/Footer Struk ---
app.post('/master/settings/shop', requireOwner, (req, res) => {
    const shopName = (req.body.shop_name || 'Prime Motowash').trim();
    const shopSlogan = (req.body.shop_slogan || '').trim();
    const shopAddress = (req.body.shop_address || '').trim();
    const shopPhone = (req.body.shop_phone || '').trim();
    const receiptFooter = (req.body.receipt_footer || 'Terima kasih atas kunjungan Anda').trim();
    const receiptFeedback = (req.body.receipt_feedback || 'Jika ada saran dan kritik silahkan hubungi 082187777080').trim();
    const receiptNumberFormat = (req.body.receipt_number_format || 'daily').trim();
    const receiptShowLogo = (req.body.receipt_show_logo === '1' || req.body.receipt_show_logo === 'on') ? '1' : '0';
    const receiptShowQr = (req.body.receipt_show_qr === '1' || req.body.receipt_show_qr === 'on') ? '1' : '0';
    const shopLogo = (req.body.shop_logo || '/img/logo.png').trim();
    const outletLatitude = (req.body.outlet_latitude || '-5.149285').trim();
    const outletLongitude = (req.body.outlet_longitude || '119.429529').trim();
    const outletRadiusMeters = (req.body.outlet_radius_meters || '100').trim();
    const outletAddress = (req.body.outlet_address || '').trim();

    db.serialize(() => {
        db.run("INSERT INTO settings (key, value) VALUES ('shop_name', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [shopName]);
        db.run("INSERT INTO settings (key, value) VALUES ('shop_slogan', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [shopSlogan]);
        db.run("INSERT INTO settings (key, value) VALUES ('shop_address', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [shopAddress]);
        db.run("INSERT INTO settings (key, value) VALUES ('shop_phone', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [shopPhone]);
        db.run("INSERT INTO settings (key, value) VALUES ('receipt_footer', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [receiptFooter]);
        db.run("INSERT INTO settings (key, value) VALUES ('receipt_feedback', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [receiptFeedback]);
        db.run("INSERT INTO settings (key, value) VALUES ('receipt_number_format', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [receiptNumberFormat]);
        db.run("INSERT INTO settings (key, value) VALUES ('receipt_show_logo', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [receiptShowLogo]);
        db.run("INSERT INTO settings (key, value) VALUES ('receipt_show_qr', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [receiptShowQr]);
        db.run("INSERT INTO settings (key, value) VALUES ('outlet_latitude', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [outletLatitude]);
        db.run("INSERT INTO settings (key, value) VALUES ('outlet_longitude', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [outletLongitude]);
        db.run("INSERT INTO settings (key, value) VALUES ('outlet_radius_meters', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [outletRadiusMeters]);
        db.run("INSERT INTO settings (key, value) VALUES ('outlet_address', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [outletAddress]);
        db.run("INSERT INTO settings (key, value) VALUES ('shop_logo', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [shopLogo], async (err) => {
            if (err) return renderMaster(res, 'Gagal menyimpan profil usaha: ' + err.message);
            refreshShopSettings();
            try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
            renderMaster(res, null, 'Profil Usaha & Titik Lokasi GPS Absensi berhasil disimpan!');
        });
    });
});

// --- Pengaturan Bonus Masuk Full Default, Tarif Komisi Konten & Denda Keterlambatan ---
app.post('/master/settings/payroll', requireOwner, (req, res) => {
    const bonus = parseRupiah(req.body.full_attendance_bonus);
    const bonusVal = isNaN(bonus) || bonus < 0 ? 0 : bonus;
    const contentRateParsed = parseRupiah(req.body.admin_content_commission);
    const contentRateVal = (isNaN(contentRateParsed) || contentRateParsed < 0) ? 10000 : contentRateParsed;

    const lateFineEnabled = (req.body.late_fine_enabled === '1' || req.body.late_fine_enabled === 'on') ? '1' : '0';
    const rawStart = String(req.body.late_fine_start_date || '2026-12-01').trim();
    const lateFineStartDate = /^\d{4}-\d{2}-\d{2}$/.test(rawStart) ? rawStart : '2026-12-01';
    const normHm = (val, fb) => {
        const s = String(val || '').trim();
        return /^\d{2}:\d{2}/.test(s) ? s.slice(0, 5) : fb;
    };
    const workStartTime = normHm(req.body.work_start_time, '07:30');
    const lateGraceTime = normHm(req.body.late_grace_time, '07:35');
    const stepParsed = parseInt(req.body.late_fine_step_minutes, 10);
    const lateFineStepMinutes = (!isNaN(stepParsed) && stepParsed >= 1 && stepParsed <= 60) ? stepParsed : 5;
    const fineAmtParsed = parseRupiah(req.body.late_fine_amount);
    const lateFineAmount = (!isNaN(fineAmtParsed) && fineAmtParsed >= 0) ? fineAmtParsed : 2000;

    db.serialize(() => {
        db.run("INSERT INTO settings (key, value) VALUES ('full_attendance_bonus', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [String(bonusVal)]);
        db.run("INSERT INTO settings (key, value) VALUES ('admin_content_commission', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [String(contentRateVal)]);
        db.run("INSERT INTO settings (key, value) VALUES ('late_fine_enabled', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [lateFineEnabled]);
        db.run("INSERT INTO settings (key, value) VALUES ('late_fine_start_date', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [lateFineStartDate]);
        db.run("INSERT INTO settings (key, value) VALUES ('work_start_time', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [workStartTime]);
        db.run("INSERT INTO settings (key, value) VALUES ('late_grace_time', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [lateGraceTime]);
        db.run("INSERT INTO settings (key, value) VALUES ('late_fine_step_minutes', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [String(lateFineStepMinutes)]);
        db.run("INSERT INTO settings (key, value) VALUES ('late_fine_amount', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [String(lateFineAmount)], async (err) => {
            if (err) return renderMaster(res, 'Gagal menyimpan pengaturan gaji & denda: ' + err.message);
            try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
            renderMaster(res, null, 'Pengaturan Gaji, Bonus Masuk Full, Komisi Konten & Denda Keterlambatan berhasil disimpan!');
        });
    });
});

// --- Pengaturan Nominal Komisi Flat Transaksi Voucher ---
app.post('/master/settings/voucher', requireOwner, (req, res) => {
    const parsed = parseRupiah(req.body.voucher_commission);
    if (parsed === null || isNaN(parsed) || parsed < 0 || parsed > 1000000) {
        return renderMaster(res, 'Komisi voucher tidak valid. Masukkan angka 0 – 1.000.000 (boleh format 4.000).');
    }
    const commissionVal = Math.round(parsed);
    db.run(
        "INSERT INTO settings (key, value) VALUES ('voucher_commission', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [String(commissionVal)],
        async (err) => {
            if (err) return renderMaster(res, 'Gagal menyimpan komisi voucher: ' + err.message);
            refreshShopSettings();
            try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
            renderMaster(res, null, `Komisi flat transaksi voucher berhasil disimpan: Rp ${commissionVal.toLocaleString('id-ID')} per layanan.`);
        }
    );
});

// --- Pengaturan & Notifikasi Telegram Bot ---
app.post('/master/settings/telegram', requireOwner, (req, res) => {
    const botToken = (req.body.bot_token || '').trim();
    const chatId = (req.body.chat_id || '').trim();
    const autoSend = (req.body.auto_send === 'on' || req.body.auto_send === '1') ? '1' : '0';
    const autoSendTime = (req.body.auto_send_time || '20:00').trim();
    const timezone = (req.body.timezone || 'Asia/Makassar').trim();

    db.serialize(() => {
        db.run("INSERT INTO settings (key, value) VALUES ('telegram_bot_token', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [botToken]);
        db.run("INSERT INTO settings (key, value) VALUES ('telegram_chat_id', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [chatId]);
        db.run("INSERT INTO settings (key, value) VALUES ('telegram_auto_send', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [autoSend]);
        db.run("INSERT INTO settings (key, value) VALUES ('telegram_auto_send_time', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [autoSendTime]);
        db.run("INSERT INTO settings (key, value) VALUES ('telegram_timezone', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [timezone], async (err) => {
            if (err) return renderMaster(res, 'Gagal menyimpan pengaturan Telegram: ' + err.message);
            try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Master] uploadDbNow error:', e.message); }
            renderMaster(res, null, 'Pengaturan Notifikasi & Jadwal Otomatis Telegram berhasil disimpan!');
        });
    });
});

// Endpoint Cron Eksternal (bisa dipanggil dari cron-job.org / uptime monitor tepat jam 20:00)
app.get('/api/cron/telegram-daily', async (req, res) => {
    try {
        const token = req.query.token;
        const validToken = process.env.CRON_SECRET || 'washpos_auto_report';
        if (token !== validToken) {
            return res.status(403).json({ success: false, message: 'Token cron tidak valid.' });
        }
        const result = await telegram.checkAndRunScheduledReport();
        res.json(result);
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/telegram/test', requireOwner, async (req, res) => {
    try {
        const sender = req.session.user ? req.session.user.username : 'Owner';
        const result = await telegram.sendTelegramTest(sender);
        res.json(result);
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/telegram/send', requireAdminOrOwner, async (req, res) => {
    try {
        const { date, includeDb } = req.body;
        const sender = req.session.user ? `${req.session.user.username} (${req.session.user.role})` : 'Kasir';
        const result = await telegram.sendTelegramReport({
            date,
            includeDb: includeDb === true || includeDb === 'true',
            senderName: sender
        });
        res.json(result);
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Akun Kas/Bank/QRIS (Owner kelola) ---
function isReservedAccountName(name) {
    return ['pendapatan', 'biaya', 'modal'].includes(String(name || '').trim().toLowerCase());
}
function isCoreSystemAccount(name) {
    return ['kas kecil', 'qris'].includes(String(name || '').trim().toLowerCase());
}

app.get('/akun', requireOwner, async (req, res) => {
    try {
        const { accounts, saldoMap } = await getAccountsWithSaldo(db, 'type, name ASC');
        db.all("SELECT * FROM journals WHERE (description LIKE 'Transfer %' OR (description LIKE 'Setor Modal %' AND account_type != 'Modal')) ORDER BY datetime(date) DESC, id DESC LIMIT 50", (e, history)=>{
            const todayWita = getWitaTime().toISOString().slice(0, 10);
            res.render('akun', { accounts, saldoMap, history: history||[], todayWita });
        });
    } catch (err) {
        return res.status(500).send('DB error');
    }
});

app.post('/akun/tambah', requireOwner, (req, res) => {
    const { name, type } = req.body;
    const allowedType=['Kas','Bank','QRIS','E-Wallet','Lainnya'];
    const t=allowedType.includes(type)? type : 'Kas';
    if (!isValidName(name,2)) return res.status(400).send('Nama akun min 2 karakter <a href="/akun">Kembali</a>');
    if (isReservedAccountName(name)) {
        return res.status(400).send('Nama akun tersebut khusus pembukuan sistem. Gunakan nama lain. <a href="/akun">Kembali</a>');
    }
    db.run("INSERT INTO accounts (name, type) VALUES (?, ?)", [name.trim(), t], async (err)=>{
        if (err) return res.status(400).send('Nama akun sudah ada (unik) <a href="/akun">Kembali</a>');
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Akun] uploadDbNow error:', e.message); }
        res.redirect('/akun');
    });
});

app.post('/akun/hapus', requireOwner, (req, res) => {
    const { id } = req.body;
    db.get("SELECT * FROM accounts WHERE id=?", [id], (e, acc)=>{
        if (!acc) return res.redirect('/akun');
        if (isCoreSystemAccount(acc.name)) {
            return res.status(400).send(`Akun inti "${acc.name}" tidak boleh dihapus karena dipakai langsung oleh modul Kasir & Pengeluaran. <a href="/akun">Kembali</a>`);
        }
        db.get("SELECT COALESCE(SUM(debit-credit),0) as saldo FROM journals WHERE account_type=?", [acc.name], (e2, row)=>{
            if (row && row.saldo !==0) return res.status(400).send(`Tidak bisa hapus: saldo ${acc.name} Rp ${row.saldo.toLocaleString('id-ID')} masih ada (pindahkan dulu). <a href="/akun">Kembali</a>`);
            db.run("DELETE FROM accounts WHERE id=?", [id], async ()=> {
                try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Akun] uploadDbNow error:', e.message); }
                res.redirect('/akun');
            });
        });
    });
});

app.post('/akun/edit', requireOwner, (req, res) => {
    const { id, name, type } = req.body;
    const allowedType=['Kas','Bank','QRIS','E-Wallet','Lainnya'];
    const t=allowedType.includes(type)? type : 'Kas';
    if (!id || !isValidName(name,2)) return res.status(400).send('Nama akun min 2 karakter <a href="/akun">Kembali</a>');
    if (isReservedAccountName(name)) {
        return res.status(400).send('Nama akun tersebut khusus pembukuan sistem. Gunakan nama lain. <a href="/akun">Kembali</a>');
    }
    db.get("SELECT * FROM accounts WHERE id=?", [id], (e, old)=>{
        if (!old) return res.status(404).send('Akun tidak ditemukan <a href="/akun">Kembali</a>');
        if (old.name===name.trim() && old.type===t) return res.redirect('/akun');
        if (isCoreSystemAccount(old.name) && name.trim().toLowerCase() !== old.name.toLowerCase()) {
            return res.status(400).send(`Nama akun inti "${old.name}" tidak boleh diubah karena dipakai langsung oleh modul Kasir & Pengeluaran. <a href="/akun">Kembali</a>`);
        }
        // cek duplikat nama
        db.get("SELECT id FROM accounts WHERE name=? AND id != ?", [name.trim(), id], async (e, dup)=>{
            if (dup) return res.status(400).send('Nama akun sudah ada (unik) <a href="/akun">Kembali</a>');
            const oldName=old.name;
            const newName=name.trim();
            try {
                await db.runTransaction(async (tx) => {
                    await tx.run("UPDATE accounts SET name=?, type=? WHERE id=?", [newName, t, id]);
                    await tx.run("DROP TRIGGER IF EXISTS no_update_journal");
                    try {
                        await tx.run("UPDATE journals SET account_type=? WHERE account_type=?", [newName, oldName]);
                    } finally {
                        await tx.run(`CREATE TRIGGER IF NOT EXISTS no_update_journal BEFORE UPDATE ON journals BEGIN SELECT RAISE(ABORT, 'Jurnal tidak boleh diupdate - gunakan reversal'); END;`);
                    }
                });
                try { await cloudSync.uploadDbNow(); } catch (errSync) { console.error('[Akun] uploadDbNow error:', errSync.message); }
                res.redirect('/akun');
            } catch (errTx) {
                console.error('[POST /akun/edit error]', errTx);
                return res.status(500).send('Gagal update akun: ' + errTx.message + ' <a href="/akun">Kembali</a>');
            }
        });
    });
});

// Helpers Penggajian (Periode Gaji WITA, Target Hari Kerja, & Pengaturan Bonus/Konten)
function getDefaultPayrollPeriod(nowWita) {
    const y = nowWita.getUTCFullYear();
    const m = nowWita.getUTCMonth();
    const d = nowWita.getUTCDate();
    const todayStr = nowWita.toISOString().slice(0, 10);
    // Saat gajian tanggal 1, otomatis hitung periode bulan lalu (tanggal 1 s/d akhir bulan 28/29/30/31)
    if (d === 1) {
        const lastPrev = new Date(Date.UTC(y, m, 0));
        const to = lastPrev.toISOString().slice(0, 10);
        const from = to.slice(0, 8) + '01';
        return { from, to, todayStr };
    }
    const from = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
    return { from, to: todayStr, todayStr };
}

async function getPayrollSettings(tx = { all: readRows }) {
    const keys = [
        'full_attendance_bonus', 'full_attendance_bonus_enabled', 'admin_content_commission',
        'late_fine_enabled', 'late_fine_start_date', 'work_start_time',
        'late_grace_time', 'late_fine_step_minutes', 'late_fine_amount'
    ];
    const rows = await tx.all(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => '?').join(',')})`, keys);
    const map = {};
    (rows || []).forEach(r => map[r.key] = r.value);
    const fullBonusNominal = map.full_attendance_bonus !== undefined ? (parseRupiah(map.full_attendance_bonus) || 0) : 150000;
    const fullBonusEnabled = map.full_attendance_bonus_enabled === '1';
    const adminContentCommission = map.admin_content_commission !== undefined ? (parseRupiah(map.admin_content_commission) || 0) : 10000;
    const lateFineEnabled = map.late_fine_enabled !== '0';
    const lateFineStartDate = map.late_fine_start_date || '2026-12-01';
    const workStartTime = map.work_start_time || '07:30';
    const lateGraceTime = map.late_grace_time || '07:35';
    const lateFineStepMinutes = Math.max(1, parseInt(map.late_fine_step_minutes || '5', 10) || 5);
    const lateFineAmount = map.late_fine_amount !== undefined ? (parseRupiah(map.late_fine_amount) || 0) : 2000;
    return {
        fullBonusNominal,
        fullBonusEnabled,
        adminContentCommission,
        lateFineEnabled,
        lateFineStartDate,
        workStartTime,
        lateGraceTime,
        lateFineStepMinutes,
        lateFineAmount
    };
}

// Routes - Rekap Komisi Pencuci & Penggajian Terintegrasi Absen (Khusus Owner)
function payrollError(res, err) {
    if (err.statusCode === 400) return res.status(400).send(escapeHtml(err.message) + ' <a href="/komisi">Kembali ke Gaji</a>');
    console.error('[Payroll]', err);
    res.status(500).send('Tidak dapat memproses data gaji. Periksa riwayat pembayaran sebelum mencoba lagi.');
}

app.get('/komisi', requireOwner, async (req, res) => {
    const defaults = getDefaultPayrollPeriod(getWitaTime());
    const from = req.query.from || defaults.from, to = req.query.to || defaults.to;
    const { worker = 'all', tab = 'payroll' } = req.query;
    try {
        const report = await db.readCommitted(async tx => payrollReport(tx, from, to, worker, await getPayrollSettings(tx)));
        const { accounts } = await getAccountsWithSaldo(db, 'id ASC');
        res.render('komisi', {
            ...report, accountOptions: accounts, from, to, activeTab: tab, selectedWorker: worker,
            todayStr: defaults.todayStr,
            successMsg: req.query.paid ? 'Pembayaran gaji berhasil dicatat. Sisa gaji telah diperbarui.'
                : req.query.konten_saved ? 'Komisi upload konten berhasil ditambahkan ke rekap dan slip gaji.' : req.query.msg || null
        });
    } catch (err) { payrollError(res, err); }
});

// Saklar cepat ON/OFF Bonus Masuk Full per akun karyawan dari halaman Gaji & Komisi
app.post('/komisi/worker-bonus-toggle', requireOwner, (req, res) => {
    const workerId = parseInt(req.body.worker_id, 10);
    const enabled = req.body.enabled === '1' ? 1 : 0;
    const from = req.body.from || '';
    const to = req.body.to || '';
    if (isNaN(workerId)) return res.redirect('/komisi');
    db.get("SELECT name FROM workers WHERE id = ?", [workerId], (e, w) => {
        const wName = w ? w.name : 'Karyawan';
        db.run("UPDATE workers SET bonus_enabled = ? WHERE id = ?", [enabled, workerId], async () => {
            try { await cloudSync.uploadDbNow(); } catch (e2) {}
            const msg = `Bonus Masuk Full untuk ${wName} ${enabled === 1 ? 'diaktifkan' : 'dinonaktifkan'}.`;
            res.redirect(`/komisi?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&tab=payroll&msg=${encodeURIComponent(msg)}`);
        });
    });
});

// Input Komisi Upload Konten Admin (Rp 10.000/konten) oleh Owner
async function pastLastDay(workerName, day) {
    return db.readCommitted(tx => tx.get('SELECT id FROM workers WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) AND resigned_on < ?', [workerName, day]));
}

app.post('/komisi/konten/add', requireOwner, async (req, res) => {
    const { worker_name, date, content_count, rate, title, period_from, period_to } = req.body;
    if (!worker_name || !worker_name.trim()) {
        return res.status(400).send('Validasi gagal: Nama Admin/Staf wajib dipilih. <a href="/komisi">Kembali</a>');
    }
    const cleanDate = (date && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) ? date.trim() : getWitaTime().toISOString().slice(0, 10);
    const countNum = Math.max(1, parseInt(content_count, 10) || 1);
    if (await pastLastDay(worker_name, cleanDate)) return res.status(400).send('Tanggal komisi melewati hari terakhir kerja.');
    const rateNum = parseRupiah(rate);
    const finalRate = (!isNaN(rateNum) && rateNum >= 0) ? rateNum : 10000;
    const totalComm = countNum * finalRate;
    const cleanTitle = title ? String(title).trim().slice(0, 150) : '';
    const createdBy = req.session.user ? req.session.user.username : 'owner';

    db.run(
        `INSERT INTO content_commissions (worker_name, date, content_count, rate, total_commission, title, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [worker_name.trim(), cleanDate, countNum, finalRate, totalComm, cleanTitle, createdBy],
        async (err) => {
            if (err) return res.status(500).send('Gagal menyimpan komisi konten: ' + err.message + ' <a href="/komisi">Kembali</a>');
            try { await cloudSync.uploadDbNow(); } catch (e) {}
            const qFrom = period_from || cleanDate.slice(0, 8) + '01';
            const qTo = period_to || getWitaTime().toISOString().slice(0, 10);
            res.redirect(`/komisi?from=${encodeURIComponent(qFrom)}&to=${encodeURIComponent(qTo)}&tab=payroll&konten_saved=1`);
        }
    );
});

// Hapus entri Komisi Upload Konten
app.post('/komisi/konten/delete', requireOwner, (req, res) => {
    const id = parseInt(req.body.id, 10);
    const from = req.body.from || '';
    const to = req.body.to || '';
    if (isNaN(id)) return res.redirect('/komisi');
    db.run("DELETE FROM content_commissions WHERE id = ?", [id], async () => {
        try { await cloudSync.uploadDbNow(); } catch (e) {}
        res.redirect(`/komisi?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&tab=payroll&msg=${encodeURIComponent('Entri komisi konten berhasil dihapus.')}`);
    });
});

// Route - Bayar Gaji Karyawan (Simpan ke payroll_records, catat ke expenses, dan catat jurnal kas keluar)
app.post('/payroll/pay', requireOwner, async (req, res) => {
    try {
        await db.runTransaction(async tx => paySalary(tx, req.body, await getPayrollSettings(tx), req.session.user.username,
            { getAccountSaldo, recordDoubleEntryJournal, getCurrentUtcSqlTimestamp }));
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Payroll] uploadDbNow error:', e.message); }
        res.redirect('/komisi?from=' + req.body.period_from + '&to=' + req.body.period_to + '&tab=payroll&paid=1');
    } catch (err) { payrollError(res, err); }
});

app.get('/komisi/slip/:workerName', requireOwner, async (req, res) => {
    const defaults = getDefaultPayrollPeriod(getWitaTime());
    const from = req.query.from || defaults.from, to = req.query.to || defaults.to;
    try {
        const report = await db.readCommitted(async tx => payrollReport(tx, from, to, req.params.workerName, await getPayrollSettings(tx)));
        const p = report.payrollSummary.find(row => row.name.toLowerCase().trim() === req.params.workerName.toLowerCase().trim());
        if (!p) return res.status(404).send('Karyawan tidak ditemukan pada periode ini.');
        const adjustment = (field, value) => p.payments.length || !req.query[field] ? value : parseRupiah(req.query[field]) || 0;
        const bonus = adjustment('bonus', p.auto_bonus);
        const kasbon = adjustment('kasbon', p.kasbon);
        const lateFine = adjustment('late_fine', p.total_late_fine);
        const grandTotalGaji = Math.max(0, p.total_daily_salary + p.total_komisi + bonus - kasbon - lateFine);
        res.render('komisi-slip', {
            layout:false, from, to, workerName:p.name, workerRole:p.role, workerPhone:p.phone, workerOffDay:p.off_day,
            daysPresent:p.days_present, lateCount:p.late_count, totalLateMinutes:p.total_late_minutes, lateFine,
            lateRows:p.late_details, lateRules:report.lateRules, targetWorkingDays:p.target_working_days,
            totalCalendarDays:p.calendar_days, offDays:p.off_days_count, isFullAttendance:p.is_full_attendance,
            fullBonusEnabled:p.bonus_enabled, dailyRate:p.daily_rate, totalDailySalary:p.total_daily_salary,
            rows:report.trxDetails.reverse(), totalMotor:p.total_motor, totalKomisi:p.total_komisi_cuci, totalOmzet:p.total_omzet,
            contentRows:report.contentRows.reverse(), totalContentCount:p.total_content_count, totalContentKomisi:p.total_content_komisi,
            bonus, kasbon, grandTotalGaji, printedAt:new Date(), payroll:p
        });
    } catch (err) { payrollError(res, err); }
});

// Routes - Reports (Owner Only) Phase 6 formal: filter, pagination, ledger, P&L breakdown, neraca
app.get('/reports', requireOwner, (req, res) => {
    const { from, to, page, limit } = req.query;
    const pageNum = Math.max(1, parseInt(page) || 1);
    const limitNum = Math.min(100, Math.max(10, parseInt(limit) || 20));
    let where = [];
    let params = [];
    if (from) { where.push("date(datetime(date, '+8 hours')) >= date(?)"); params.push(from); }
    if (to) { where.push("date(datetime(date, '+8 hours')) <= date(?)"); params.push(to); }
    const whereClause = where.length ? "WHERE " + where.join(" AND ") : "";

    db.all(`SELECT * FROM journals ${whereClause} ORDER BY datetime(date) ASC, id ASC`, params, (err, allJournals) => {
        // Jurnal pagination (filter applied)
        db.get(`SELECT COUNT(*) as total FROM journals ${whereClause}`, params, (e, row) => {
            const total = row ? row.total : 0;
            const totalPages = Math.max(1, Math.ceil(total / limitNum));
            const safePage = Math.min(pageNum, totalPages);
            const offset = (safePage - 1) * limitNum;
            db.all(`SELECT * FROM journals ${whereClause} ORDER BY datetime(date) DESC, id DESC LIMIT ? OFFSET ?`, [...params, limitNum, offset], (e, journals) => {
                // Aggregate filtered (kas besar + kecil + QRIS + bank)
                let fKas=0, fKasBesar=0, fKasKecil=0, fPendapatan=0, fDiskon=0, fBiaya=0;
                const fAkunSaldo = {};
                const isKas = (t)=> t!=='Pendapatan' && t!=='Biaya' && t!=='Modal' && t!==DISCOUNT_ACCOUNT;
                (allJournals||[]).forEach(j=>{
                    if(j.account_type==='Pendapatan') fPendapatan+= j.credit - j.debit;
                    if(j.account_type===DISCOUNT_ACCOUNT) fDiskon+= j.debit - j.credit;
                    if(j.account_type==='Biaya') fBiaya+= j.debit - j.credit;
                    if(isKas(j.account_type)){
                        const v=j.debit - j.credit;
                        fKas+=v;
                        const normAkun = (j.account_type==='Kas') ? 'Kas Kecil' : j.account_type;
                        fAkunSaldo[normAkun] = (fAkunSaldo[normAkun] || 0) + v;
                        if(normAkun==='Kas Besar') fKasBesar+=v;
                        else if(normAkun==='Kas Kecil') fKasKecil+=v;
                    }
                });
                const fPendapatanNeto = fPendapatan - fDiskon;
                const fLaba=fPendapatanNeto - fBiaya;
                // Ledger: hitung saldo berjalan dari awal (terlama->terbaru), lalu balik ke terbaru->terlama untuk tampilan
                const ledger={};
                const sorted=[...(allJournals || [])].sort((a,b)=> (parseUtcTimestampMs(a.date) - parseUtcTimestampMs(b.date)) || (a.id - b.id));
                sorted.forEach(j=>{
                    if(!ledger[j.account_type]) ledger[j.account_type]=[];
                    const prev=ledger[j.account_type].length? ledger[j.account_type][ledger[j.account_type].length-1].balance:0;
                    let delta=0;
                    if(isKas(j.account_type)) delta=j.debit - j.credit;
                    else if(j.account_type==='Pendapatan' || j.account_type==='Modal') delta=j.credit - j.debit;
                    else delta=j.debit - j.credit;
                    const bal=prev+delta;
                    ledger[j.account_type].push({ ...j, balance: bal });
                });
                Object.keys(ledger).forEach(akun => {
                    ledger[akun].reverse();
                });
                // P&L breakdown per kategori biaya (from expenses filtered)
                let expWhere=[]; let expParams=[];
                if(from){ expWhere.push("date(datetime(date, '+8 hours')) >= date(?)"); expParams.push(from); }
                if(to){ expWhere.push("date(datetime(date, '+8 hours')) <= date(?)"); expParams.push(to); }
                const expClause=expWhere.length? "WHERE "+expWhere.join(" AND "):"";
                db.all(`SELECT category, SUM(amount) as total FROM expenses ${expClause} GROUP BY category ORDER BY total DESC`, expParams, (e, biayaPerKategori)=>{
                    // Inventory total for neraca (stock * assume value? use stock count)
                    db.all("SELECT SUM(stock) as totalStock FROM inventory", (e, invRow)=>{
                        const totalStock = invRow && invRow[0] ? invRow[0].totalStock||0 : 0;
                        // KPI for dashboard-like
                        const today=getWitaTime().toISOString().slice(0,10);
                        const firstDay=getWitaTime().toISOString().slice(0,8) + '01';
                        db.get("SELECT COALESCE(SUM((LENGTH(license_plate) - LENGTH(REPLACE(license_plate, '/', ''))) + 1), 0) as c, SUM(price + COALESCE(discount,0)) as omzet FROM sales WHERE date(datetime(date, '+8 hours'))=date(?)", [today], (e, todayRow)=>{
                            db.get(`SELECT SUM(price + COALESCE(discount,0)) as omzetBulan FROM sales WHERE date(datetime(date, '+8 hours')) >= date(?)`, [firstDay], (e, bulanRow)=>{
                                db.all(`SELECT date(datetime(date, '+8 hours')) as tgl, ${UNIT_COUNT_SQL} as trx, SUM(price + COALESCE(discount,0)) as omzet FROM sales WHERE date(datetime(date, '+8 hours')) >= date(?, '-6 days') GROUP BY date(datetime(date, '+8 hours')) ORDER BY tgl ASC`, [today], (e, tren)=>{
                                    db.all("SELECT * FROM accounts ORDER BY type, name ASC", (e, accounts)=>{
                        db.all("SELECT account_type, SUM(debit - credit) as saldo FROM journals GROUP BY account_type", (e, saldoRows)=>{
                            const saldoMap={};
                            (saldoRows||[]).forEach(r=> saldoMap[r.account_type]=r.saldo);
                            // Gabungkan saldo 'Kas' lama ke 'Kas Kecil'
                            if(saldoMap['Kas']) { saldoMap['Kas Kecil']=(saldoMap['Kas Kecil']||0)+saldoMap['Kas']; delete saldoMap['Kas']; }
                            const isFiltered = Boolean(from || to);
                            res.render('reports', { 
                                journals, allJournals, total, totalPages, currentPage: safePage, limit: limitNum, query:{from: from||'', to: to||''}, isFiltered,
                                totalPendapatan: fPendapatan, totalDiskon: fDiskon, totalPendapatanNeto: fPendapatanNeto, totalBiaya: fBiaya, totalKas: fKas, totalKasBesar: fKasBesar, totalKasKecil: fKasKecil, labaBersih: fLaba,
                                ledger, biayaPerKategori: biayaPerKategori||[], totalStock, accounts: accounts||[], saldoMap, fAkunSaldo,
                                kpiToday: todayRow||{c:0, omzet:0}, kpiBulan: bulanRow||{omzetBulan:0}, tren: tren||[]
                            });
                        });
                    });
                                });
                            });
                        });
                    });
                });
            });
        });
    });
});

app.post('/kas/setor-modal', requireOwner, (req, res) => {
    const { to_kas, amount, tx_date, description } = req.body;
    const amt = parseRupiah(amount);
    if (!to_kas || !String(to_kas).trim()) {
        return res.status(400).send('Validasi gagal: Akun tujuan wajib dipilih. <a href="/akun">Kembali</a>');
    }
    if (isNaN(amt) || amt < 1000) {
        return res.status(400).send('Validasi gagal: Nominal minimal Rp 1.000. <a href="/akun">Kembali</a>');
    }
    const cleanDate = tx_date && /^\d{4}-\d{2}-\d{2}$/.test(String(tx_date).trim()) ? String(tx_date).trim() : '';
    const todayWita = getWitaTime().toISOString().slice(0, 10);
    let journalDate;
    if (!cleanDate || cleanDate === todayWita) {
        const nowUtcDate = new Date().toISOString().slice(0, 10);
        journalDate = (nowUtcDate === todayWita)
            ? new Date().toISOString().slice(0, 19).replace('T', ' ')
            : `${todayWita} 00:00:01`;
    } else {
        // Jam 09:00 WITA (01:00 UTC) agar filter tanggal & tampilan WITA selalu jatuh tepat di tanggal yang dipilih
        journalDate = `${cleanDate} 01:00:00`;
    }
    const targetAcc = String(to_kas).trim();
    const cleanDesc = description ? String(description).trim().slice(0, 120) : '';
    const desc = cleanDesc ? `Setor Modal → ${targetAcc}: ${cleanDesc}` : `Setor Modal → ${targetAcc}`;

    db.get("SELECT name FROM accounts WHERE name = ?", [targetAcc], async (errAcc, accRow) => {
        if (errAcc || !accRow) {
            return res.status(400).send('Akun tujuan tidak ditemukan. <a href="/akun">Kembali</a>');
        }
        try {
            await db.runTransaction(async (tx) => {
                await recordDoubleEntryJournal(tx, {
                    date: journalDate,
                    description: desc,
                    debitAccount: targetAcc,
                    creditAccount: 'Modal',
                    amount: amt
                });
            });
            try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[SetorModal] uploadDbNow error:', e.message); }
            res.redirect('/akun?success=' + encodeURIComponent(`Berhasil menambah Rp ${amt.toLocaleString('id-ID')} ke ${targetAcc}`));
        } catch (errTx) {
            console.error('[SetorModal transaction error]', errTx);
            return res.status(500).send('Gagal mencatat modal: ' + errTx.message + ' <a href="/akun">Kembali</a>');
        }
    });
});

app.post('/kas/transfer', requireOwner, async (req, res) => {
    const { from_kas, to_kas, amount, description } = req.body;
    const fromAcc = from_kas ? String(from_kas).trim() : '';
    const toAcc = to_kas ? String(to_kas).trim() : '';
    const amt = parseRupiah(amount);
    if (!fromAcc || !toAcc || fromAcc.toLowerCase() === toAcc.toLowerCase()) {
        return res.status(400).send('Validasi gagal: Akun asal & tujuan harus berbeda. <a href="/reports">Kembali</a>');
    }
    if (isReservedAccountName(fromAcc) || isReservedAccountName(toAcc)) {
        return res.status(400).send('Validasi gagal: Nama akun sistem tidak diperbolehkan untuk transfer. <a href="/reports">Kembali</a>');
    }
    if (isNaN(amt) || amt < 1000) return res.status(400).send('Validasi gagal: Nominal ≥1000. <a href="/reports">Kembali</a>');
    try {
        await db.runTransaction(async (tx) => {
            const accRows = await tx.all("SELECT name FROM accounts WHERE name IN (?, ?)", [fromAcc, toAcc]);
            const foundAccs = new Set((accRows || []).map(a => a.name));
            if (!foundAccs.has(fromAcc) || !foundAccs.has(toAcc)) {
                const errAcc = new Error('Validasi gagal: Akun asal atau akun tujuan tidak ditemukan di master akun.');
                errAcc.statusCode = 400;
                throw errAcc;
            }
            const saldo = await getAccountSaldo(tx, fromAcc);
            if (saldo < amt) {
                const errSaldo = new Error(`Saldo ${fromAcc} tidak cukup (Rp ${saldo.toLocaleString('id-ID')}).`);
                errSaldo.statusCode = 400;
                throw errSaldo;
            }
            const desc = description ? `Transfer ${fromAcc}→${toAcc}: ${description}` : `Transfer ${fromAcc} → ${toAcc}`;
            await recordDoubleEntryJournal(tx, {
                description: desc,
                debitAccount: toAcc,
                creditAccount: fromAcc,
                amount: amt
            });
        });
        try { await cloudSync.uploadDbNow(); } catch (e) { console.error('[Transfer] uploadDbNow error:', e.message); }
        res.redirect('/reports');
    } catch (errTx) {
        if (errTx && errTx.statusCode === 400) {
            return res.status(400).send(`${errTx.message} <a href="/reports">Kembali</a>`);
        }
        console.error('[Transfer transaction error]', errTx);
        return res.status(500).send('Gagal memproses transfer kas: ' + errTx.message + ' <a href="/reports">Kembali</a>');
    }
});

app.get(['/kas/kecil', '/kas/qris'], requireAdminOrOwner, async (req, res, next) => {
    const qris = req.path.replace(/\/$/, '') === '/kas/qris';
    try {
        const history = await db.readCommitted(tx => cashHistory(tx, qris, req.query, getWitaDateStr()));
        res.render('kas-history', history);
    } catch (err) {
        if (err.statusCode === 400) {
            return res.status(400).send(escapeHtml(err.message) + ' <a href="' + (qris ? '/kas/qris' : '/kas/kecil') + '">Kembali</a>');
        }
        next(err);
    }
});

app.get('/api/service-price', requireAdminOrOwner, (req, res) => {
    const name = req.query.name;
    db.get("SELECT price FROM services WHERE name = ?", [name], (err, row) => {
        res.json({ price: row ? row.price : 0 });
    });
});

// Error handler untuk upload foto (multer)
app.use((err, req, res, next) => {
    let backUrl = '/';
    const rawBack = req.headers.referer || req.originalUrl || '/';
    try {
        if (typeof rawBack === 'string') {
            if (rawBack.startsWith('/') && !rawBack.startsWith('//')) {
                backUrl = rawBack;
            } else {
                const parsed = new URL(rawBack);
                if (req.headers.host && parsed.host === req.headers.host) {
                    backUrl = parsed.pathname + parsed.search;
                }
            }
        }
    } catch (_) {
        backUrl = '/';
    }
    const safeBack = escapeHtml(backUrl);
    const safeMsg = escapeHtml((err && err.message) ? String(err.message) : 'Upload error');
    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).send(`Validasi gagal: Ukuran berkas foto melebihi batas (maksimal 4MB). <a href="${safeBack}">Kembali</a>`);
        return res.status(400).send(`Upload foto gagal: ${safeMsg}. <a href="${safeBack}">Kembali</a>`);
    }
    if (err && err.message && (err.message.includes('Hanya') || err.message.includes('gambar'))) {
        return res.status(400).send(`Validasi gagal: ${safeMsg}. <a href="${safeBack}">Kembali</a>`);
    }
    next(err);
});

// Graceful shutdown untuk Render / Docker
const gracefulShutdown = async (signal) => {
    console.log(`[Server] Signal ${signal} diterima. Menyimpan database ke cloud...`);
    try {
        await cloudSync.uploadDb();
        console.log('[Server] Database berhasil tersimpan di Supabase.');
    } catch (e) {
        console.error('[Server] Gagal sinkronisasi saat shutdown:', e.message);
    }
    process.exit(0);
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Start server - 0.0.0.0 untuk Render / Railway / Docker
async function startServer() {
    if (process.env.RENDER_GIT_COMMIT) {
        const result = await db.runTransaction(tx => applyInventoryRelease(tx,getCurrentUtcSqlTimestamp()));
        if (result) console.log('[Stok] Migrasi 30/12/2026:',result);
    }
    app.listen(PORT, '0.0.0.0', onListening);
}

function onListening() {
    console.log(`Server is running at port ${PORT}`);
    
    // Self-test
    setTimeout(() => {
        require('http').get(`http://localhost:${PORT}/healthz`, (resp) => {
            let data = '';
            resp.on('data', (chunk) => { data += chunk; });
            resp.on('end', () => {
                console.log(`Self-test /healthz: ${resp.statusCode} ${data}`);
            });
        }).on("error", (err) => {
            console.log("Self-test Error: " + err.message);
        });
    }, 3000);

    // Scheduler Laporan Otomatis Telegram Harian (Cek tiap 30 detik)
    setInterval(() => {
        telegram.checkAndRunScheduledReport().catch(e => {
            console.error('[Telegram Auto-Report Interval Error]', e.message);
        });
    }, 30 * 1000);

    // Jalankan cek catch-up setelah server baru menyala (misal server baru bangun setelah jam tutup)
    setTimeout(() => {
        telegram.checkAndRunScheduledReport().catch(e => {
            console.error('[Telegram Initial Catch-Up Error]', e.message);
        });
    }, 10 * 1000);
}

startServer().catch(err => {
    console.error('[Startup] Gagal menyiapkan data stok:', err.message);
    process.exitCode = 1;
});

