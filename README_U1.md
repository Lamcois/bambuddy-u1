# Bambuddy — Snapmaker U1 Edition (Moonraker / Klipper)

Bản fork từ **[maziggy/bambuddy](https://github.com/maziggy/bambuddy) (`v1.2.5.7`)**, bổ sung tích hợp **Snapmaker U1** (4 đầu in Klipper/Moonraker) chạy **chung một giao diện** với **Bambu Lab** (A1/P1/X1/H2...), giữ nguyên 100% tính năng gốc cho máy Bambu Lab.

---

## 1. Tính năng cho Snapmaker U1

- **Hiển thị chung trên trang Printers**:
  - Card U1 gọn cùng chiều cao với card Bambu Lab A1: 4 đầu in `T1–T4` (màu nhựa, loại nhựa, nhiệt độ hiện tại/mục tiêu, đánh dấu đầu đang hoạt động) + `Bed` trong 1 hàng, kèm 3 cảm biến `Cavity / Driver X / Driver Y`, hàng quạt, và các nút điều khiển cơ bản (Đèn khoang in, Pause/Resume/Stop, Upload/Print).
- **Camera MJPEG trực tiếp**:
  - Proxy thẳng luồng `/webcam/stream.mjpg` (1 kết nối liên tục, fallback sang `/webcam/snapshot.jpg` nếu cần) vào cửa sổ Camera nổi của Bambuddy (kéo thả, co giãn, giữ kết nối liên tục không tự reconnect).
- **Remote Screen nổi (kéo thả / co giãn)**:
  - Nút biểu tượng màn hình (`Monitor`) ở chân card U1 mở cửa sổ nổi **Remote Screen** qua backend proxy (`/api/v1/printers/{id}/screen/snapshot` + `/screen/touch`, hỗ trợ `X-Api-Key` và `ETag`), hiển thị FPS thực tế và cho phép chạm điều khiển từ xa.
- **Bảng Điều khiển 6 tab nổi (kéo thả / co giãn)**:
  - Nút **Điều khiển** mở cửa sổ nổi với 6 tab dùng đúng bộ G-code Klipper/Helix của Snapmaker U1:
    1. **Nhiệt độ**: `T1–T4`, `heater_bed`, đọc `Cavity`, `Tắt nung tất cả`, preset `PLA`/`PETG`.
    2. **Đầu in**: Chọn đầu `T1–T4` (`T<n> A0`), `Nạp nhựa` (`AUTO_FEEDING`), `Rút khỏi đầu` (`TOOL_UNLOAD`), `Đùn/Rút ±10mm`, đặt màu/loại/hãng nhựa (`SET_COLOR`/`SET_MATERIAL`/`SET_VENDOR`), `Pressure Advance` (`SET_PRESSURE_ADVANCE`).
    3. **Di chuyển**: `Home All/XY/Z` (`G28`), `Tắt motor` (`M84`), jog `X/Y/Z` theo bước `0.1 / 1 / 10 mm` (tự động khóa khi máy đang in).
    4. **Quạt & đèn**: `Quạt làm mát` (`M106`), `Cavity Fan`, `Exhaust Fan`, `Circulation Fan` (`SET_FAN_SPEED`), `Đèn khoang in` (`SET_LED LED=cavity_led ...`).
    5. **Đang in**: `Tạm dừng`, `Tiếp tục`, `Hủy in`, `Dừng khẩn` (`M112`), `Tốc độ in` (`M220`), `Lưu lượng` (`M221`), `Bỏ vật thể` (`EXCLUDE_OBJECT`).
    6. **Macro**: Tự động liệt kê macro người dùng từ Klipper (ẩn macro hệ thống `_` / `INNER_`) kèm hộp thoại xác nhận trước khi chạy.
- **Upload & In G-code chuẩn U1**:
  - Nhận diện chính xác file G-code của Snapmaker U1 (`; printer_model = Snapmaker U1`), lọc đúng máy in tương thích trong Print Modal và upload nguyên vẹn qua Moonraker.

---

## 2. Tương thích Firmware: Chính hãng (Stock) vs Extended Firmware

| Tính năng | Firmware chính hãng (Stock) | Extended Firmware (paxx12) |
| :--- | :---: | :---: |
| Trạng thái máy, 4 đầu in `T1–T4`, `Cavity / Driver X / Y` | Có | Có |
| Điều khiển 6 tab (Nhiệt, Đầu in, Di chuyển, Quạt/Đèn, Đang in, Macro) | Có | Có |
| Upload & In G-code, Print Queue | Có | Có |
| Camera (`/webcam/stream.mjpg`) | Có | Có |
| **Remote Screen** (`/screen/snapshot`, `/screen/touch`) | Không hỗ trợ | **Có** |
| **Xác thực `X-Api-Key` qua nginx cổng `80`** | Không bắt buộc (dùng cổng `7125`, bỏ trống API Key) | **Có** (cổng `80` + API Key) |

> **Lưu ý khi dùng Firmware chính hãng (Stock)**: Khi thêm máy Snapmaker U1 trong Bambuddy, chọn cổng **`7125`** và **để trống** ô API Key (trừ khi bạn tự cấu hình xác thực Moonraker). Mọi tính năng trừ *Remote Screen* đều hoạt động bình thường.

---

## 3. Cài đặt & Build bằng Docker

### Yêu cầu
- Máy chủ Linux (Ubuntu/Debian) hoặc Windows/macOS có **Docker** và **Docker Compose**.
- Máy in Snapmaker U1 cùng mạng LAN hoặc kết nối qua Tailscale/VPN.

### Bước 1: Clone mã nguồn
```bash
git clone https://github.com/Lamcois/bambuddy-u1.git
cd bambuddy-u1
```

### Bước 2: Build Docker image
> Nếu Docker trên máy chưa cài `buildx` (legacy builder), chạy thêm lệnh `sed` bên dưới để bỏ cờ `--mount=type=cache` trong `Dockerfile` trước khi build:

```bash
# Bỏ --mount=type=cache nếu dùng Docker legacy builder (không có buildx)
sed -i 's|--mount=type=cache,target=[^ ]* ||g' Dockerfile

# Build image
docker build -t bambuddy-u1:1.2.5.7-u1 .
```

### Bước 3: Chạy container với `docker-compose.u1.yml`
```bash
mkdir -p data logs
docker compose -f docker-compose.u1.yml up -d
```

Mặc định Bambuddy mở ở cổng **`8010`**: `http://<IP-may-chu>:8010/` (có thể đổi biến `PORT` trong `docker-compose.u1.yml`).

---

## 4. Thêm Snapmaker U1 vào Bambuddy

1. Mở Bambuddy (`http://<IP-may-chu>:8010/`) → **Printers** → **Add Printer**.
2. Chọn loại kết nối **Moonraker / Klipper (Snapmaker U1)**:
   - **Name**: `Snapmaker U1`
   - **IP Address**: IP LAN hoặc Tailscale của U1 (ví dụ `192.168.1.x`)
   - **Port**:
     - `80` nếu dùng Extended Firmware qua nginx proxy
     - `7125` nếu dùng Firmware chính hãng (Stock)
   - **API Key**: dán API Key (nếu bật *Require Login* trên Extended Firmware), hoặc để trống nếu dùng Stock không bật auth.
   - **Serial**: đặt mã định danh duy nhất bất kỳ (ví dụ `MOONRAKER-U1-01`).
3. Lưu lại — card **Snapmaker U1** sẽ xuất hiện ngay bên cạnh các máy Bambu Lab.

---

## 5. Quay về bản Bambuddy gốc (nếu cần)

Dữ liệu DB nằm trong thư mục `./data/`. Để quay về bản gốc của `maziggy/bambuddy`, chỉ cần đổi `image:` trong compose về `ghcr.io/maziggy/bambuddy:v1.2.5.7` và chạy `docker compose up -d`.
