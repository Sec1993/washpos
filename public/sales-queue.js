'use strict';

// FormData utuh (termasuk foto) ditulis sebelum jaringan digunakan.
// ID pembayaran pekerjaan = ID pekerjaan, juga ketika perangkat berganti.
(() => {
    const el = id => document.getElementById(id);
    const form = el('saleForm');
    const button = el('sendSale');
    const account = String(CASHIER.id);
    const headers = { 'X-WashPOS-Queue': '1', 'X-WashPOS-User': account };
    const key = (intent, id) => account + ':' + intent + ':' + id;
    const plates = str => str.split(/[/,&]/).map(s => s.toUpperCase().replace(/[^A-Z0-9]/g, '')).filter(Boolean);
    const newId = () => window.crypto?.randomUUID?.() ||
        'tx-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    const values = (entry, name) => entry.fields.filter(([k]) => k === name).map(([,v]) => v);
    const first = (entry, name) => values(entry, name)[0] || '';
    let serverOrders = INITIAL_ORDERS, queue = [], storage;
    let busy = false, saving = false, retryTimer, refreshSeq = 0, historySeq = 0;
    let mode = 'start', editing = null, requestedReceipt = null;

    function openStorage() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open('washpos-sales', 1);
            req.onupgradeneeded = () => req.result.createObjectStore('outbox', { keyPath: 'key' });
            req.onsuccess = () => resolve(req.result);
            req.onerror = req.onblocked = () => reject(new Error('Penyimpanan lokal tidak tersedia.'));
        });
    }

    // Tunggu oncomplete, bukan hanya onsuccess dari operasi put.
    function transaction(action, readonly = false) {
        return new Promise((resolve, reject) => {
            const tx = storage.transaction('outbox', readonly ? 'readonly' : 'readwrite');
            const req = action(tx.objectStore('outbox'));
            tx.oncomplete = () => resolve(req.result);
            tx.onabort = tx.onerror = () => reject(tx.error);
        });
    }

    async function loadQueue() {
        const entries = await transaction(s => s.getAll(IDBKeyRange.bound(account + ':', account + ':\uffff')), true);
        queue = entries.sort((a,b) => a.created - b.created);
        render();
    }

    // Versi lama hanya mengantrekan tunai di localStorage. Gunakan ID lama bila ada.
    async function migrate() {
        const legacyKey = 'washpos_offline_sales';
        const legacy = JSON.parse(localStorage.getItem(legacyKey) || '[]');
        if (!legacy.length) return;
        for (const item of legacy) if (!item.client_tx_id) item.client_tx_id = newId();
        localStorage.setItem(legacyKey, JSON.stringify(legacy));
        for (const item of legacy) {
            const id = item.client_tx_id;
            const fields = Object.entries(item).flatMap(([k,v]) => [].concat(v).map(val => [k, String(val)]));
            const entry = { id, key: key('pay', id), intent:'pay', created:Date.now(), fields, plate:item.license_plate };
            await transaction(s => s.put(entry));
        }
        localStorage.removeItem(legacyKey);
    }

    function node(tag, className, text) {
        const out = document.createElement(tag);
        out.className = className;
        if (text != null) out.textContent = text;
        return out;
    }

    function action(text, classes, handler) {
        const btn = node('button', 'btn btn-sm ' + classes, text);
        btn.type = 'button';
        btn.addEventListener('click', handler);
        return btn;
    }

    function message(text, type = 'success', receipt) {
        const box = el('salesMessage');
        box.className = 'alert alert-' + type + ' py-2';
        box.textContent = text;
        if (receipt) {
            const link = node('a', 'alert-link ms-2', 'Lihat struk #' + receipt);
            link.href = '/receipt/' + receipt;
            box.append(link);
        }
    }

    function problem(text) {
        el('submitProblem').textContent = text;
        el('submitProblem').hidden = !text;
    }

    function storageError(err) {
        console.error('Penyimpanan kasir', err);
        const text = 'Penyimpanan perangkat gagal. Jangan tutup halaman atau input ulang. Periksa ruang kosong dan riwayat transaksi.';
        message(text, 'danger');
        problem(text);
    }

    function activeOrders() {
        const map = new Map(serverOrders.map(o => [o.id,o]));
        for (const entry of queue) {
            if (entry.intent === 'start' && !entry.rejected && !map.has(entry.id)) {
                map.set(entry.id, entry.order);
            }
        }
        return Array.from(map.values());
    }

    function ticket(order, summary = false) {
        const card = node('article','wash-ticket');
        const top = node('div','d-flex align-items-start justify-content-between gap-2');
        const time = new Date(order.openedAt.replace(' ','T') + 'Z');
        const stamp = time.toLocaleString('id-ID',{ timeZone:'Asia/Makassar',day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit' });
        top.append(node('strong','plate',order.license_plate), node('span','stamp text-nowrap',order.local ? 'Di HP' : stamp));
        card.append(top, node('div','mt-1 fw-semibold', [order.customer_name,order.motor_name].filter(Boolean).join(' · ')),
            node('div','text-muted small', order.service_names.join(' + ') + ' · ' + order.worker_name));
        const row = node('div', 'mt-2 d-flex align-items-center flex-wrap gap-2');
        row.append(node('strong','me-auto', 'Rp ' + formatRupiah(order.subtotal)));
        if (summary) {
            row.append(action('Kembali ke antrean','btn-outline-secondary', () => {
                if (editing) reset();
                else switchMode('start');
            }));
        } else if (queue.some(q => q.id === order.id && q.intent === 'pay')) {
            row.append(node('span','small text-danger fw-semibold','Pembayaran tertunda'));
        } else {
            if (!order.local && (CASHIER.role === 'owner' || CASHIER.name === order.openedBy)) {
                row.append(action('Batalkan','btn-link text-secondary', () => cancel(order)));
            }
            row.append(action('Bayar','wash-pay px-3', () => {
                if (saving || editing) return;
                requestedReceipt = null;
                switchMode('pay', order);
                el('salesFormCard').scrollIntoView({ behavior:'smooth' });
            }));
        }
        card.append(row);
        return card;
    }

    function render() {
        const board = el('openOrders'), pending = el('pendingSales');
        const orders = activeOrders();
        el('orderCount').textContent = orders.length;
        board.classList.toggle('mt-2', !!orders.length);
        board.replaceChildren(...orders.map(o => ticket(o)));
        el('boardStatus').textContent = orders.length ? 'Belum lunas. Pilih Bayar saat pelanggan siap.' :
            'Belum ada antrean. Catat motor lewat Mulai cuci.';
        pending.replaceChildren();
        if (!queue.length) return;
        const box = node('div','alert alert-danger mb-3');
        const title = node('div','d-flex align-items-center justify-content-between gap-2 flex-wrap');
        const retry = action('Kirim ulang','btn-outline-danger', () => sync(true));
        retry.disabled = busy;
        title.append(node('strong','',queue.length + ' kiriman belum terkonfirmasi'),retry);
        box.append(title,node('div','small','Data tersimpan di perangkat ini. Jangan input ulang. Sinkronisasi otomatis berjalan saat halaman Penjualan terbuka.'));
        for (const item of queue) {
            const row = node('div','queue-line border-top border-danger-subtle mt-2 pt-2 small');
            row.append(node('strong','',item.plate + ' · ' + (item.intent === 'start' ? 'Mulai cuci' : 'Pembayaran')),
                node('div','', item.error || (navigator.onLine ? 'Menunggu konfirmasi server…' : 'Menunggu koneksi internet.')));
            if (item.login) {
                const link = node('a','alert-link','Masuk kembali');
                link.href = '/login';
                row.append(link);
            }
            if (item.rejected) {
                if (item.editable) row.append(action('Perbaiki', 'btn-light mt-1 me-2', () => restore(item)));
                row.append(action('Hapus dari perangkat','btn-link text-danger mt-1', async () => {
                    if (!confirm('Sudah periksa antrean dan riwayat? Hapus kiriman yang ditolak untuk ' + item.plate + ' dari perangkat ini?')) return;
                    await transaction(s => s.delete(item.key));
                    if (editing === item.key) reset();
                    await loadQueue();
                    refresh();
                }));
            }
            box.append(row);
        }
        pending.append(box);
    }

    function switchMode(next, order = null) {
        const starting = next === 'start';
        mode = next;
        checkoutOrder = order;
        el('modeStart').setAttribute('aria-pressed', String(starting));
        el('modePay').setAttribute('aria-pressed', String(!starting));
        el('saleModes').hidden = !!order;
        el('cancelEdit').hidden = !editing;
        el('modeStart').disabled = el('modePay').disabled = !!editing;
        el('workDetails').hidden = el('workDetails').disabled = !!order;
        el('paymentDetails').hidden = el('paymentDetails').disabled = starting;
        el('startInfo').hidden = !starting;
        el('orderSummary').hidden = !order;
        el('orderSummary').replaceChildren(...(order ? [ticket(order,true)] : []));
        button.textContent = starting ? 'Masukkan ke antrean' : 'Simpan pembayaran & cetak struk';
        el('akunKasSelect').value = '';
        el('promoGrabToggle').checked = el('voucherToggle').checked = false;
        handleVoucherChange();
        handlePromoGrabChange();
        hapusFotoPromo();
        toggleQrisProof();
        problem('');
        if (!editing) el('clientTxId').value = order?.id || newId();
    }

    function reset() {
        editing = null;
        form.reset();
        setMotorCount(1);
        switchMode('start');
    }

    function restore(item) {
        if (saving) return;
        requestedReceipt = null;
        const linked = first(item,'order_id');
        const order = linked && activeOrders().find(o => o.id === linked);
        if (linked && !order) return message('Periksa antrean. Pekerjaan ini sudah tidak terbuka.', 'danger');
        reset();
        editing = item.key;
        switchMode(item.intent, order || null);
        el('clientTxId').value = item.id;
        const get = name => first(item,name);
        if (!order) {
            form.elements.customer_name.value = get('customer_name');
            form.elements.phone.value = get('phone');
            const n = Number(get('motor_count')) || 1;
            setMotorCount(n);
            if (n > 1) {
                motorSlotsData = Array.from({length:n},(_,i) => ({
                    plat: values(item,'motor_plats')[i], motorName: values(item,'motor_names')[i],
                    service: values(item,'service_names')[i], worker: values(item,'motor_workers')[i]
                }));
                renderMotorSlots();
            } else {
                el('platSingleInput').value = get('license_plate');
                el('motorNameSingleInput').value = get('motor_name');
                el('singleWorkerSelect').value = get('worker_name');
            }
            for (const check of form.querySelectorAll('.layanan-check')) {
                check.checked = !check.disabled && values(item,'service_names').includes(check.value);
            }
        }
        el('akunKasSelect').value = get('akun_kas');
        toggleQrisProof();
        el('voucherToggle').checked = !!get('is_voucher');
        el('promoGrabToggle').checked = !!get('is_promo_grab');
        handleVoucherChange();
        el('voucherNumberSelect').value = get('voucher_number');
        updatePriceMulti();
        if (get('price') && !get('is_voucher')) el('price').value = get('price');
        for (const [name,file] of item.fields) {
            if (!(file instanceof Blob) || !window.DataTransfer) continue;
            const input = form.elements.namedItem(name);
            const transfer = new DataTransfer();
            transfer.items.add(file);
            input.files = transfer.files;
            input.dispatchEvent(new Event('change'));
        }
        problem(item.error);
        el('salesFormCard').scrollIntoView();
    }

    async function request(url, body) {
        const ctl = new AbortController();
        const timeout = setTimeout(() => ctl.abort(), 35000);
        try {
            const res = await fetch(url, { method: body ? 'POST' : 'GET', body, headers, signal:ctl.signal });
            if (res.status === 401 || (res.redirected && new URL(res.url).pathname === '/login')) {
                return { login:true, error:'Masuk kembali dengan akun yang sama untuk menyinkronkan.' };
            }
            const json = res.headers.get('content-type')?.includes('application/json');
            const data = json ? await res.json() : null;
            if (res.ok && data) return data;
            if (res.status === 429) return { error:'Server membatasi akses. Pengiriman akan dicoba lagi.' };
            if (res.status >= 400 && res.status < 500 && res.status !== 408) {
                const reason = data?.error || (await res.text()).replace(/<[^>]+>/g, '').slice(0, 180);
                return { rejected:true, editable:res.status === 400 || res.status === 413,
                    error:reason || 'Pengiriman ditolak. Periksa data dan riwayat.' };
            }
            return { error:data?.error || 'Server belum mengonfirmasi. Akan dicoba lagi.' };
        } catch {
            return { error:'Koneksi terputus atau server belum merespons. Akan dicoba lagi.' };
        } finally {
            clearTimeout(timeout);
        }
    }

    async function refresh(manual = false) {
        const seq = ++refreshSeq;
        const result = await request('/sales/orders');
        if (seq !== refreshSeq) return;
        if (Array.isArray(result.orders)) {
            serverOrders = result.orders;
            await loadQueue();
        } else if (manual || result.login) {
            message(result.error || 'Antrean belum diperbarui.', 'danger');
        }
    }

    // Sinkronisasi di latar belakang tidak boleh mengosongkan formulir berikutnya.
    async function refreshHistory() {
        const seq = ++historySeq;
        try {
            const response = await fetch(location.href, { headers, cache:'no-store' });
            if (!response.ok || response.redirected) return;
            const next = new DOMParser().parseFromString(await response.text(), 'text/html');
            if (seq !== historySeq) return;
            for (const id of ['cashSummary', 'salesHistory']) {
                const updated = next.getElementById(id);
                if (updated) el(id).replaceWith(updated);
            }
            const vouchers = next.getElementById('voucherNumberSelect');
            if (vouchers && !el('voucherToggle').checked) {
                el('voucherNumberSelect').replaceChildren(...vouchers.options);
                el('voucherToggle').disabled = next.getElementById('voucherToggle').disabled;
            }
        } catch {
            // Struk sudah terkonfirmasi. Jangan kirim ulang karena tampilan gagal diperbarui.
            el('salesMessage').append(' Muat ulang halaman untuk melihat saldo terbaru.');
        }
    }

    async function cancel(order) {
        if (queue.some(item => item.id === order.id)) {
            return message('Tunggu konfirmasi kiriman sebelum membatalkan.', 'danger');
        }
        if (!confirm('Batalkan pekerjaan yang belum dibayar untuk ' + order.license_plate + '?')) return;
        const result = await request('/sales/orders/' + encodeURIComponent(order.id) + '/cancel', new FormData());
        if (result.cancelled) {
            if (checkoutOrder?.id === order.id) reset();
            message('Pekerjaan ' + order.license_plate + ' dibatalkan.');
        } else message(result.error || 'Pembatalan belum dikonfirmasi. Periksa antrean.', 'danger');
        await refresh();
    }

    async function deliver(item) {
        const body = new FormData();
        for (const [k,v] of item.fields) body.append(k,v);
        const stalled = item.intent === 'pay' && queue.some(q => q.intent === 'start' && q.id === item.id && q.rejected);
        const result = stalled
            ? { error:'Pekerjaan awal ditolak. Periksa antrean dan riwayat sebelum mencatat pembayaran.', rejected:true }
            : await request('/sales', body);
        const ack = result.ok && (Number.isInteger(result.saleId) ||
            (item.intent === 'start' && result.order?.id === item.id));
        if (!ack) {
            item.rejected = !!result.rejected;
            item.editable = !!result.editable;
            item.login = !!result.login;
            if (requestedReceipt === item.key) requestedReceipt = null;
            item.error = result.error || 'Server belum mengonfirmasi transaksi.';
            item.attempt = (item.attempt || 0) + 1;
            item.retryAt = Date.now() + Math.min(120000, 5000 * (2 ** Math.min(item.attempt, 5)));
            // Jangan kembalikan kiriman yang sudah diakui di tab lain.
            await transaction(store => {
                const req = store.get(item.key);
                req.onsuccess = () => {
                    if (req.result?.created === item.created) store.put(item);
                };
                return req;
            });
            return;
        }
        refreshSeq++;
        serverOrders = serverOrders.filter(o => o.id !== item.id);
        if (result.order) serverOrders.push(result.order);
        await transaction(store => store.delete(item.key));
        if (result.saleId) {
            message(item.plate + ' sudah tercatat.', 'success', result.saleId);
            if (requestedReceipt === item.key && queue.length === 1) {
                requestedReceipt = null;
                window.location.assign('/receipt/' + result.saleId);
            } else refreshHistory();
        } else {
            message('Masuk antrean · ' + item.plate);
        }
    }

    async function sync(manual = false) {
        if (busy || !storage) return;
        busy = true;
        clearTimeout(retryTimer);
        let needLogin = false;
        try {
            await loadQueue();
            if (!navigator.onLine) return;
            for (const item of [...queue]) {
                if (item.rejected || (!manual && item.retryAt > Date.now())) continue;
                if (item.intent === 'pay' && queue.some(q => q.id === item.id && q.intent === 'start' && !q.rejected)) continue;
                await deliver(item);
                await loadQueue();
                if (item.login) { needLogin = true; break; }
            }
        } catch (err) {
            storageError(err);
        } finally {
            busy = false;
            render();
            const next = queue.filter(q => !q.rejected && !q.login &&
                !(q.intent === 'pay' && queue.some(s => s.intent === 'start' && q.id === s.id)));
            if (next.length && navigator.onLine && !needLogin) {
                const due = Math.min(...next.map(item => item.retryAt || 0));
                retryTimer = setTimeout(() => sync(), Math.max(500, due - Date.now()));
            }
        }
    }

    function buildEntry() {
        const id = checkoutOrder?.id || el('clientTxId').value;
        const fd = new FormData(form);
        fd.set('intent',mode);
        fd.set('client_tx_id',id);
        if (checkoutOrder) fd.set('order_id',id);
        // Kamera HP dapat menaruh foto yang sama di input utama dan cadangan.
        for (const name of ['photo','promo_photo','voucher_photo']) {
            const file = fd.get(name)?.size ? fd.get(name) : fd.get(name + '_fallback');
            fd.delete(name);
            fd.delete(name + '_fallback');
            if (file?.size && (name !== 'promo_photo' || fd.has('is_promo_grab'))) fd.set(name, file);
        }
        const plate = checkoutOrder?.license_plate || fd.get('license_plate');
        const entry = { id, key:key(mode,id), created:Date.now(), intent:mode, plate, fields:[...fd.entries()] };
        if (mode === 'start') {
            entry.order = { id, local:true, openedBy:CASHIER.name, openedAt:new Date().toISOString().slice(0,19),
                customer_name:fd.get('customer_name'), license_plate:plate, motor_name:fd.get('motor_name'),
                worker_name:fd.get('worker_name'), service_names:fd.getAll('service_names'),
                motor_count:currentMotorCount, subtotal:parseRupiah(el('price').value) || 0 };
        }
        return entry;
    }

    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (!storage || saving || !validatePenjualan(form)) return;
        const item = buildEntry();
        const keys = plates(item.plate);
        if (!keys.length || (mode === 'start' && (keys.length !== currentMotorCount ||
            new Set(keys).size !== currentMotorCount || (currentMotorCount === 1 && !form.querySelector('.layanan-cuci:checked'))))) {
            return problem('Isi satu plat berbeda dan pilih satu paket cuci per motor.');
        }
        const conflict = str => plates(str).some(p => keys.includes(p));
        if (!checkoutOrder && activeOrders().some(o => o.id !== item.id && conflict(o.license_plate))) {
            return problem('Plat ini sudah masuk antrean. Pilih Bayar pada motor tersebut.');
        }
        if (queue.some(q => q.key !== editing && q.intent === 'pay' && conflict(q.plate) &&
                !(editing && q.id === item.id && q.rejected && mode === 'start'))) {
            return problem('Masih ada kiriman pembayaran untuk plat ini. Gunakan Kirim ulang.');
        }
        saving = true;
        button.disabled = true;
        button.textContent = 'Menyimpan di perangkat…';
        try {
            await transaction(s => editing ? s.put(item) : s.add(item));
            requestedReceipt = item.intent === 'pay' && !busy && navigator.onLine ? item.key : null;
            reset();
            window.scrollTo({top:0,behavior:'smooth'});
            await loadQueue();
            // Kasir dapat mencatat motor lain saat server lambat.
            if (!busy) sync();
        } catch (err) {
            storageError(err);
        } finally {
            saving = false;
            button.disabled = false;
            button.textContent = mode === 'start' ? 'Masukkan ke antrean' : 'Simpan pembayaran & cetak struk';
        }
    });

    async function init() {
        reset();
        render();
        try {
            storage = await openStorage();
            await migrate();
            await loadQueue();
        } catch (err) {
            storageError(err);
            return;
        }
        button.disabled = false;
        el('cancelEdit').onclick = () => reset();
        form.addEventListener('input', () => { requestedReceipt = null; });
        el('modeStart').onclick = () => { if (!saving && !editing && mode !== 'start') switchMode('start'); };
        el('modePay').onclick = () => {
            requestedReceipt = null;
            if (!saving && !editing && mode !== 'pay') switchMode('pay');
        };
        el('refreshOrders').onclick = () => refresh(true);
        window.addEventListener('online', () => sync(true).then(() => refresh()));
        window.addEventListener('offline', render);
        window.addEventListener('pageshow', e => {
            if (e.persisted) {
                requestedReceipt = null;
                reset();
                refreshHistory();
                sync(true).then(() => refresh());
            }
        });
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) sync().then(() => refresh());
        });
        await sync(true);
    }

    init();
})();
