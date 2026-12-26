# VideoSave API (Backend)

API backend cho **VideoSave** — trích xuất/tải video đa nền tảng bằng `yt-dlp` và làm nét video bằng `ffmpeg`.

- **Production:** https://dowload-video-api.onrender.com
- **Repository:** https://github.com/duycuongdev/dowload-video-api

## Endpoints
- `GET /api/health` — Kiểm tra trạng thái server (dùng cho Render health check & Uptime monitor).
- `POST /api/video-info` — Lấy thông tin video (TikTok tự động fallback sang `yt-dlp` khi `tikwm` trả lỗi `403`).
- `GET /api/preview` — Proxy stream xem trước video.
- `GET /api/download` — Proxy stream tải video trực tiếp.
- `GET /api/download-ytdlp` — Tải & ghép hình/tiếng qua `yt-dlp` + `ffmpeg`.
- `GET /api/progress/:jobId` — Tiến trình tải thời gian thực (SSE).
- `POST /api/cancel/:jobId` — Hủy tác vụ tải đang chờ/chạy.
- `POST /api/sharpen-video` — Nâng cấp và làm nét video (`1080p`, `2k`, `4k`) bằng `ffmpeg` (`scale=lanczos` + `unsharp=5:5`, xuất MP4 `H.264 yuv420p`, giới hạn `50 MB`).
- `POST /api/convert-mp3` — Tách âm thanh MP3 (`128 / 192 / 320 kbps`, mặc định FE dùng `320 kbps`) từ video bằng `ffmpeg` (giới hạn `50 MB`).

## Quyền riêng tư & Bảo mật
- Không lưu trữ file lâu dài, không dùng database. Thư mục tạm (`os.tmpdir()`) được xóa sạch ngay sau khi gửi xong hoặc hủy/lỗi.
- Tích hợp `helmet`, `express-rate-limit`, CORS whitelist qua `ALLOWED_ORIGINS` và chặn SSRF các dải IP nội bộ/cloud metadata.
- Chặn commit `server/cookies/` và `.env` trong `.gitignore`.

## Chạy ở máy local

```bash
npm install
npm run dev
```

Mặc định bind `127.0.0.1:3001`.

## Biến môi trường

Tạo file `.env` từ `.env.example`:

```env
PORT=3001
HOST=0.0.0.0
NODE_ENV=production
ALLOWED_ORIGINS=https://dowload-videos-web.vercel.app
MAX_CONCURRENT_MERGES=1
```

## Deploy lên Render
- Runtime: **Docker** (`Dockerfile` đã cài sẵn `python3` và `ffmpeg`).
- Health Check Path: `/api/health`.
- Thêm biến môi trường `ALLOWED_ORIGINS` trỏ tới domain Vercel.
