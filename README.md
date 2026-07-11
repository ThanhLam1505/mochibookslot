# Bookslot Web

Thu muc nay la he thong book slot rieng, khong dung vao app Windows hien tai.

## Cau truc

- `frontend`: giao dien cho nguoi dung book slot.
- `backend`: server nhan form, bat buoc anh bill, luu booking va gui email cho streamer.
- `deploy`: mau cau hinh VPS voi systemd va Nginx.
- `docker-compose.yml`: chay bang Docker tren VPS.

## Chay thu tren may

```powershell
cd S:\bookslot\bookslot-web\backend
copy .env.example .env
```

Doi `EMAIL_MODE=log` trong file `.env` neu chi muon test form ma chua cau hinh SMTP.

```powershell
node server.js
```

Mo:

```text
http://localhost:3000
```

## Cau hinh email

Sua `bookslot-web/backend/.env`:

```env
PORT=3000
PUBLIC_BASE_URL=http://103.200.23.193:3000
STREAMER_EMAIL=email-cua-ban@example.com
MAIL_FROM=email-cua-ban@example.com
MAIL_FROM_NAME=Book Slot
EMAIL_MODE=smtp
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=email-cua-ban@example.com
SMTP_PASS=mat-khau-ung-dung
MAX_UPLOAD_MB=8
```

Neu dung Gmail, `SMTP_PASS` nen la App Password, khong phai mat khau dang nhap Gmail.

## Dua len VPS bang Docker

Tren VPS:

```bash
sudo apt update
sudo apt install -y git docker.io docker-compose-plugin
sudo mkdir -p /opt/bookslot-web
```

Copy thu muc `bookslot-web` len `/opt/bookslot-web`, sau do:

```bash
cd /opt/bookslot-web
cp backend/.env.example backend/.env
nano backend/.env
sudo docker compose up -d --build
```

Link tam thoi se la:

```text
http://103.200.23.193:3000
```

Can mo port 3000 tren firewall/VPS panel neu truy cap tu ben ngoai.

## Dua len VPS bang Node.js va systemd

Tren VPS:

```bash
sudo apt update
sudo apt install -y nodejs
sudo mkdir -p /opt/bookslot-web
```

Copy thu muc `bookslot-web` len `/opt/bookslot-web`, sua file `.env`, roi:

```bash
sudo cp /opt/bookslot-web/deploy/bookslot.service /etc/systemd/system/bookslot.service
sudo systemctl daemon-reload
sudo systemctl enable --now bookslot
sudo systemctl status bookslot
```

## Gan domain hoac link dep

Neu co domain, tro ban ghi `A` ve IP VPS:

```text
103.200.23.193
```

Sua `deploy/nginx-bookslot.conf` thay `your-domain.com` bang domain cua ban, copy vao Nginx:

```bash
sudo apt install -y nginx
sudo cp /opt/bookslot-web/deploy/nginx-bookslot.conf /etc/nginx/sites-available/bookslot
sudo ln -s /etc/nginx/sites-available/bookslot /etc/nginx/sites-enabled/bookslot
sudo nginx -t
sudo systemctl reload nginx
```

Khi do link se la:

```text
http://ten-domain-cua-ban
```
