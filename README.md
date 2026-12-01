# MailHub

Dashboard multi-akun untuk **email domain sendiri** (cPanel/Roundcube dan sejenisnya). Panel kiri berisi daftar akun, bagian tengah menampilkan dashboard atau webmail akun yang dipilih, dan isinya diperbarui **realtime**.

## Menjalankan

Butuh Node.js 18 atau lebih baru.

```bash
npm install
npm start
```

Buka http://127.0.0.1:3000

## Menambah akun

Klik **+ Tambah**, isi **link webmail**, **alamat email**, dan **password**. Host IMAP dideteksi dari link webmail (mencoba `webmail.domain.com`, `mail.domain.com`, `imap.domain.com`). Bila gagal, buka **Pengaturan server** dan isi IMAP host, port, serta SMTP host/port secara manual (cPanel umumnya: IMAP 993, SMTP 465).

## Fitur (mengikuti tampilan Roundcube)

- **Compose**: tulis email, Cc/Bcc, lampiran (maks. 20 MB), simpan draf, saran alamat dari Contacts. Email terkirim otomatis disalin ke folder Sent.
- **Mail**: folder (Inbox, Drafts, Sent, Junk, Trash, Archive, dan folder lain) dengan jumlah belum dibaca, pencarian (subjek/pengirim/penerima), dan pembaca email dengan lampiran yang bisa diunduh.
- **Toolbar**: Select (pilih banyak pesan), Threads (kelompokkan menurut subjek), Options (hanya belum dibaca, tandai semua dibaca), Refresh, Reply, Reply all, Forward, Delete, Archive, Junk, Mark (dibaca/belum dibaca/bintang), More (pindahkan ke folder, simpan pengirim ke kontak).
- **Contacts**: buku alamat. **Calendar**: kalender bulanan dengan acara. **Settings**: nama pengirim, tanda tangan, SMTP, ganti password, hapus akun.
- **Webmail Home**: membuka webmail asli di tab baru.
- **Dashboard**: ringkasan akun, status koneksi, belum dibaca, dan email masuk terbaru.

## Catatan

- Email baru muncul otomatis lewat IMAP IDLE + Server-Sent Events (realtime untuk Inbox).
- **Contacts dan Calendar disimpan lokal di MailHub** (`data/`), bukan disinkronkan dengan Contacts/Calendar di webmail Roundcube Anda.
- Forward belum menyertakan lampiran dari pesan asli.
- Login memakai IMAP, bukan iframe webmail (webmail memblokir iframe). Karena itu tampilannya meniru webmail, bukan menampilkan webmail aslinya.
- Password disimpan terenkripsi (AES-256-GCM) di `data/accounts.json`; kunci di `data/secret.key` (atau env `SECRET_KEY`). Jangan bagikan folder `data/`.
- Secara default hanya bisa diakses dari komputer sendiri. Di server publik:

```bash
HOST=0.0.0.0 APP_PASSWORD=passwordkuat SECRET_KEY=rahasiapanjang npm start
```

  Pasang juga HTTPS (Nginx/Caddy). `APP_PASSWORD` mengaktifkan login dasar untuk seluruh dashboard.
- Verifikasi sertifikat TLS dimatikan secara default karena hosting bersama sering memakai sertifikat atas nama server. Set `STRICT_TLS=1` untuk mengaktifkannya.
- Gambar eksternal di email diblokir secara default; skrip di dalam email tidak dijalankan.

## Struktur

```
server.js        backend (Express, IMAP, SMTP, SSE)
public/          frontend (index.html, style.css, app.js)
data/            dibuat otomatis (akun terenkripsi, kontak, kalender, kunci)
```
