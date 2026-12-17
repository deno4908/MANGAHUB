# DCN Lab

API đọc dữ liệu trực tiếp & web test đọc truyện cho nguồn `damconuong.cafe`, tương thích 100% schema MangaHub. Python 3.12, FastAPI, BeautifulSoup + `lxml`, `httpx[http2]`.

## Cài đặt trên Windows

Mở PowerShell trong thư mục `damconuong-lab`:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

## Chế độ Trực tiếp — Không dùng SQLite (Khuyên dùng)

Lấy dữ liệu trực tiếp theo thời gian thực qua **HTTP/2 keep-alive + parser `lxml` + RAM LRU/TTL cache** (0 file SQLite, không cần cào chờ, truy cập tức thì toàn bộ **1.576 trang ≈ 56.736 truyện** và **toàn bộ 201 thể loại**):

```powershell
.\.venv\Scripts\python.exe server.py --direct --authorized --port 8791
```

Mở trình duyệt:
- **Web test đọc truyện**: `http://127.0.0.1:8791/`
- **Health check**: `http://127.0.0.1:8791/health` (`"mode": "direct", "sqlite": false`)
- **Toàn bộ 201 thể loại**: `http://127.0.0.1:8791/api/manga/genres`
- **Danh sách truyện (tất cả 1.576 trang, 36 truyện/trang)**:
  `http://127.0.0.1:8791/api/manga/damconuong-filtered?page=1&limit=36`
- **Duyệt theo bất kỳ thể loại nào (toàn bộ 201 thể loại)**:
  `http://127.0.0.1:8791/api/manga/damconuong-filtered?genre=anh-dong&page=1`
  `http://127.0.0.1:8791/api/manga/damconuong-filtered?genre=manhwa&page=2`
- **Chi tiết truyện**: `http://127.0.0.1:8791/api/manga/detail/dcn-<slug>`
- **Đọc chương (stateless token `dcn-p-...`, không cần bảng tra cứu DB)**:
  `http://127.0.0.1:8791/api/manga/chapter/<token>`

### Tối ưu hiệu năng cho Web
- **0 SQLite, 0 tải file lớn**: Chỉ trả về đúng trang đang xem (~3–5 KB nén `GZipMiddleware`), kèm `ETag` (`304 Not Modified`), `Cache-Control` và `CORSMiddleware`.
- **Singleflight per-URL lock**: Nhiều người dùng mở cùng 1 trang/chương chỉ gửi đúng 1 request lên nguồn; các lượt sau trả ngay từ RAM cache trong **<5 ms**.
- **Ảnh tải trực tiếp từ CDN**: `zs.wtcdn.xyz` phục vụ ảnh `.webp`/`.avif`/ảnh động trực tiếp (HTTP 200 không chặn Referer), kết hợp `loading="lazy" decoding="async" referrerpolicy="no-referrer"` và CSS `content-visibility: auto` để cuộn mượt không lag CPU.
- **Tuân thủ `robots.txt`**: Chỉ đọc các đường công khai được phép (`/`, `/danh-sach`, `/the-loai/<slug>`, `/truyen/<slug>[/<chapter>]`), không gọi `/api/`, `/livewire/`, `/tim-kiem` và dừng an toàn nếu gặp HTTP 401/403 hoặc challenge.

## Chế độ Cào lưu SQLite tùy chọn (nếu cần lưu kho cục bộ)

```powershell
# Cào danh sách + chi tiết (có --resume và --incremental)
.\.venv\Scripts\python.exe lab.py crawl --authorized --dataset live --pages 100 --details --max-details 300 --concurrency 2 --delay 0.5
# Cào 201 thể loại vào SQLite
.\.venv\Scripts\python.exe lab.py crawl --authorized --dataset live --pages 0 --genres --concurrency 2 --delay 0.5
# Chạy server từ SQLite kèm lazy fallback
.\.venv\Scripts\python.exe server.py --dataset live --live-fallback --authorized
```

## Kiểm thử

```powershell
.\.venv\Scripts\python.exe -m unittest -v
```
