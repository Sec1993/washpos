const cloudSync = require('./cloudSync');

console.log('==================================================');
console.log('   WASHPOS - CLOUD DATABASE SYNCHRONIZER         ');
console.log('==================================================');

(async () => {
    try {
        const success = await cloudSync.downloadDb();
        if (success) {
            console.log('[Startup] Sinkronisasi database cloud berhasil!');
        } else {
            if (process.env.RENDER_GIT_COMMIT) throw new Error('Database produksi tidak berhasil diunduh.');
            console.log('[Startup] Sinkronisasi cloud selesai (menggunakan data lokal jika ada).');
        }
    } catch (err) {
        if (process.env.RENDER_GIT_COMMIT) {
            // npm start menjalankan server hanya setelah sinkronisasi berhasil.
            console.error('[Startup] Batal agar database kosong tidak menimpa data produksi:', err.message);
            process.exitCode = 1;
            return;
        }
        console.error('[Startup] Catatan: Sinkronisasi gagal, server tetap melanjutkan.', err.message);
    }
})();
