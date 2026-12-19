# Quy trình rà soát và dọn rò rỉ đường dẫn thật ngoài kho mã (Issue #144)

Sổ tay ngắn dành cho người vận hành để phát hiện và thay thế đường dẫn hệ thống tệp thật trong các tệp kế hoạch cục bộ cũ hoặc ghi chép ngoài kho mã mà không làm lộ giá trị thật trong nhật ký, issue hay PR.

## 1. Các vùng bắt buộc kiểm tra

1. **Thư mục kế hoạch cục bộ cũ:** Các bản nháp `tick-plan.json`, `add-plan*.json`, tệp nháp `.md`/`.txt` trong thư mục kế hoạch ngoài git (`<STATE_DIR>/plans` hoặc thư mục nháp phiên làm việc).
2. **Nhật ký và ghi chép cục bộ không theo dõi (untracked):** Các tệp `.log`, `.jsonl`, bản xuất kiểm toán cục bộ hoặc `.phase0-scratch/` (ngoại trừ vùng bảo vệ `<HOME>/.routersync/keep`).
3. **Ghi chú trên hệ thống quản trị nhiệm vụ bên ngoài:** Mô tả thẻ công việc, bình luận bàn giao, nhật ký sự cố trên trang quản trị đám mây — xuất tạm ra tệp `.md`/`.json` trong thư mục nháp cục bộ để quét chỉ-đọc trước khi cập nhật lại lên trang quản trị.

## 2. Bảng ký hiệu thay thế chuẩn

| Mẫu đường dẫn thật | Ký hiệu thay thế | Ví dụ sau khi che |
| --- | --- | --- |
| Thư mục kho mã `Router-Sync` | `<REPO>` | `<REPO>/packages/cli/src/index.ts` |
| Thư mục trạng thái điều khiển RouterSync | `<STATE_DIR>` | `<STATE_DIR>/inbox.json` |
| Thư mục cấu hình ứng dụng chuyển vùng (`AppData/Roaming`) | `<APPDATA>` | `<APPDATA>/routersync/ranking.yaml` |
| Thư mục dữ liệu cục bộ (`AppData/Local`) | `<LOCALAPPDATA>` | `<LOCALAPPDATA>/routersync/backups` |
| Thư mục người dùng hệ điều hành còn lại | `<HOME>` | `<HOME>/notes/audit.md` |

## 3. Quét chỉ-đọc (0 sửa tệp, 0 chạm `keep`)

`tools/guard/scan-local-paths.mjs` chỉ đọc nội dung tệp, tự động bỏ qua `<HOME>/.routersync/keep`, và tự che khóa bí mật (`<REDACTED_SECRET>`) cùng tên tài khoản khỏi dòng xem trước:

```sh
node tools/guard/scan-local-paths.mjs "<DUONG_DAN_THU_MUC_CAN_QUET>"
node tools/guard/scan-local-paths.mjs "<DUONG_DAN_THU_MUC_CAN_QUET>" --json
```

Mã thoát `0`: không phát hiện đường dẫn thật. Mã thoát `1`: còn đường dẫn thật cần thay thủ công bằng ký hiệu chuẩn.

## 4. Danh sách kiểm tra sau khi dọn (`--verify-clean`)

```sh
node tools/guard/scan-local-paths.mjs "<DUONG_DAN_THU_MUC_CAN_QUET>" --verify-clean --detect-os-user
```

- [ ] Lệnh trả mã thoát `0` và in `[CLEAN]` (`findings: []`, `integrityErrors: []`).
- [ ] Mọi tệp `.json`/`.jsonl` phân tích cú pháp hợp lệ (`0` lỗi `INVALID_JSON`/`INVALID_JSONL`); cấu trúc bảng và khối mã Markdown nguyên vẹn.
- [ ] Với ghi chú đã xuất từ trang quản trị bên ngoài: cập nhật bản sạch lên trang quản trị và dọn tệp xuất tạm trong thư mục nháp.

## 5. Điều cấm cứng

- **Tuyệt đối không** dán đường dẫn thật, tên người dùng hệ điều hành, email cá nhân hay khóa API vào issue, PR, commit hoặc mã nguồn.
- **Tuyệt đối không** xóa, di chuyển hoặc ghi đè bất kỳ tệp nào trong `<HOME>/.routersync/keep` hay tự ý ghi đè dữ liệu khi chưa có lệnh ủy quyền của chủ dự án.
