# RouterSync — Kế hoạch Phát hành & Cổng Cắt Bản (`RELEASE-CANDIDATE.md`)

- **Phục vụ:** `S10` (chuẩn hóa chính sách phát hành `1.0.0` và định danh lại `0.1.0` theo C45 §4 WP0) & `S9` (liên kết cổng thí điểm chạy thật `WP9`)
- **Nguồn đặc tả:** `docs/SPEC.md` (`S1`–`S10`)
- **Sổ tay thí điểm chạy thật & cắt bản chi tiết:** `docs/runbook/LIVE-E2E-v2.md` (chạy cổng tiền kiểm chỉ đọc `routersync live-check` trước khi thí điểm)
- **Công cụ chuẩn bị nâng phiên bản:** `tools/release/prepare-v1-release.mjs` (mặc định `--dry-run`; đội bot **không** tự nâng số phiên bản lên `main`, **không** tạo tag, **không** chạy `npm publish`)

---

## 1. Định danh lại `0.1.0` và Chiến lược Phát hành `1.0.0`

| Phiên bản | Trạng thái chính thức | Mục đích & Phạm vi | Quyền phát hành |
|---|---|---|---|
| **`0.1.0`** | **Bản chẩn đoán chỉ đọc — KHÔNG phát hành** *(Read-Only Diagnostic Snapshot, Unreleased)* | Ảnh chụp nền tảng M1–M4 (quét L1/L2/L3, lập kế hoạch tất định, 24 công cụ MCP chỉ đọc, grant/token/read-back trên combo thử nghiệm, đóng gói tarball 5 OS). Chưa đáp ứng mục tiêu tối cao S1–S9 nên **không đưa lên npm**. | Không phát hành |
| **`1.0.0-rc.1`** *(tùy chọn)* | **Ứng viên phát hành trên dist-tag `next`** *(sau khi hoàn tất `WP9`)* | Bản xem trước đầy đủ đặc tả `S1`–`S10` trên npm với dist-tag `next`, chỉ xuất bản nếu chủ dự án muốn kiểm thử cài đặt công khai trước khi cắt `1.0.0`. | **Chỉ chủ dự án** (`chờ chủ dự án`) |
| **`1.0.0`** | **Bản phát hành công khai đầu tiên (`latest`)** | Bản đầy đủ đặc tả `S1`–`S10` (`WP0`–`WP9`) sau khi chủ dự án hoàn tất đợt thí điểm chạy thật ở `WP9` và xác nhận đạt toàn bộ tiêu chí đo được. | **Chỉ chủ dự án** (`chờ chủ dự án`) |

> **Lý do giữ nguyên `0.1.0` trong `package.json` trong suốt `WP0`–`WP9`:** Bộ kiểm thử chấp nhận đóng gói (`test/acceptance/at-167-release-packaging.test.ts`) đang khóa kiểm tra phiên bản `0.1.0` trên nền hiện hành để tránh lệch phát hành sớm. Khi `WP9` hoàn tất và chủ dự án chốt cắt bản `1.0.0-rc.1` hoặc `1.0.0`, chủ dự án (hoặc vé cắt bản riêng được chủ dự án duyệt) chạy `tools/release/prepare-v1-release.mjs` với `--write` để nâng đồng bộ phiên bản workspace và cập nhật kiểm thử chấp nhận tương ứng.

---

## 2. Danh sách 8 gói công bố (`@routersync/*`) và 2 gói nội bộ

| STT | Tên gói npm | Thư mục workspace | `private` | Phiên bản nền | Đích phát hành |
|---:|---|---|---|---|---:|
| 1 | `@routersync/adapter-sdk` | `packages/adapter-sdk` | `false` | `0.1.0` | `1.0.0` *(hoặc `1.0.0-rc.1`)* |
| 2 | `@routersync/core` | `packages/core` | `false` | `0.1.0` | `1.0.0` *(hoặc `1.0.0-rc.1`)* |
| 3 | `@routersync/sources` | `packages/sources` | `false` | `0.1.0` | `1.0.0` *(hoặc `1.0.0-rc.1`)* |
| 4 | `@routersync/adapter-9router` | `packages/adapter-9router` | `false` | `0.1.0` | `1.0.0` *(hoặc `1.0.0-rc.1`)* |
| 5 | `@routersync/adapter-omniroute` | `packages/adapter-omniroute` | `false` | `0.1.0` | `1.0.0` *(hoặc `1.0.0-rc.1`)* |
| 6 | `@routersync/daemon` | `packages/daemon` | `false` | `0.1.0` | `1.0.0` *(hoặc `1.0.0-rc.1`)* |
| 7 | `@routersync/cli` | `packages/cli` | `false` | `0.1.0` | `1.0.0` *(hoặc `1.0.0-rc.1`)* |
| 8 | `@routersync/mcp-server` | `packages/mcp-server` | `false` | `0.1.0` | `1.0.0` *(hoặc `1.0.0-rc.1`)* |
| — | `routersync` *(gói gốc monorepo)* | `.` | `true` | `0.1.0` | Đồng bộ phiên bản, **không publish** |
| — | `@routersync/ui` *(giao diện cục bộ)* | `packages/ui` | `true` | `0.1.0` | Đồng bộ phiên bản, **không publish** |

---

## 3. Cổng tiền điều kiện trước khi chủ dự án phát hành

Chủ dự án chỉ nên thực hiện phát hành khi toàn bộ các cổng sau đều **XANH**:

1. **Hoàn tất đủ 10 gói việc `WP0`–`WP9`** trong `docs/BACKLOG.md` với đủ 4 bằng chứng RACI (PR squash-merged bởi Ops, commit trên `main`, CI `main` 5 OS xanh ở `attempt=1`, gói bằng chứng `evidence/d1`, `evidence/d2`, `evidence/d3` đạt verifier chuẩn SẠCH).
2. **Thí điểm chạy thật `WP9` đạt 100% cả 5 tiêu chí định lượng** theo đúng `docs/runbook/LIVE-E2E-v2.md` do chính chủ dự án xác nhận sau khi chạy `routersync live-check` (1 combo + 1 tệp cấu hình harness qua `propose` → `auto-safe` → diễn tập `freeze` & hoàn tác khớp từng byte, 0 model loại sai, 0 token ở các chu kỳ tick tất định, 0 can thiệp thủ công ngoài kịch bản).
3. **Kiểm đóng gói & bảo mật sạch:**
   ```sh
   pnpm verify:release
   node tools/agent/pack-verify.mjs
   node tools/agent/security-audit.mjs
   node tools/agent/scan-private-names.mjs origin/main HEAD
   ```
4. **Quyền sở hữu scope `@routersync` trên npm** đã được chủ dự án thiết lập và đăng nhập (`npm whoami`), cập nhật ngày phát hành thực tế trong `CHANGELOG.md`.

---

## 4. Lệnh chuẩn bị & phát hành (Chỉ chủ dự án tự chạy)

### Bước 1 — Xem trước nâng phiên bản workspace (mặc định chỉ đọc `--dry-run`)

```sh
# Xem trước cắt bản xem trước 1.0.0-rc.1 (dist-tag next)
node tools/release/prepare-v1-release.mjs --target 1.0.0-rc.1 --dry-run

# Xem trước cắt bản chính thức 1.0.0 (dist-tag latest)
node tools/release/prepare-v1-release.mjs --target 1.0.0 --dry-run
```

### Bước 2 — Áp nâng phiên bản (chỉ chạy trên nhánh release sau WP9)

```sh
# Tùy chọn A: cắt bản 1.0.0-rc.1
node tools/release/prepare-v1-release.mjs --target 1.0.0-rc.1 --write

# Hoặc Tùy chọn B: cắt thẳng 1.0.0
node tools/release/prepare-v1-release.mjs --target 1.0.0 --write
```

Sau khi áp nâng phiên bản, chạy lại kiểm thử đầy đủ và kiểm đóng gói:

```sh
pnpm build
pnpm verify:release
node tools/agent/pack-verify.mjs
```

### Bước 3 — Gắn tag đơn lẻ tường minh & xuất bản lên npm (chỉ chủ dự án)

> **Quy tắc git an toàn:** Luôn gắn và đẩy **từng tag đơn lẻ tường minh** (tuyệt đối không đẩy hàng loạt nhánh hoặc toàn bộ tag một lúc).

#### Tùy chọn A — Phát hành bản xem trước `1.0.0-rc.1` lên dist-tag `next`

```sh
git tag -a v1.0.0-rc.1 -m "Release v1.0.0-rc.1"
git push origin v1.0.0-rc.1

# Xuất bản đúng 8 gói private=false theo thứ tự phụ thuộc lên dist-tag next
for pkg in adapter-sdk core sources adapter-9router adapter-omniroute daemon cli mcp-server; do
  pnpm --filter "./packages/${pkg}" publish --access public --tag next --no-git-checks
done
```

#### Tùy chọn B — Phát hành chính thức `1.0.0` lên dist-tag `latest`

```sh
git tag -a v1.0.0 -m "Release v1.0.0"
git push origin v1.0.0

# Xuất bản đúng 8 gói private=false theo thứ tự phụ thuộc lên dist-tag latest
for pkg in adapter-sdk core sources adapter-9router adapter-omniroute daemon cli mcp-server; do
  pnpm --filter "./packages/${pkg}" publish --access public --no-git-checks
done
```

---

## 5. Hàng đợi `chờ chủ dự án`

1. Xác nhận/tạo tổ chức hoặc scope `@routersync` trên npm trước khi phát hành `1.0.0-rc.1` hoặc `1.0.0`.
2. Chọn mục tiêu thí điểm thật cho `WP9` (1 combo router + 1 tệp cấu hình harness), chạy `routersync live-check`, và tự thực hiện sổ tay `docs/runbook/LIVE-E2E-v2.md` khi đội báo trạng thái "sẵn sàng chạy thật".
3. Quyết định đi thẳng `1.0.0` hay xuất bản `1.0.0-rc.1` lên dist-tag `next` trước, rồi trực tiếp chạy các lệnh gắn tag và `publish` ở Mục 4.

---

## 6. Lộ trình Cắt Bản Hậu Soak `v1.2.0-rc.1` / `v1.2.0` (Pre-release)

Tài liệu ghi chú phát hành chi tiết và 3 giới hạn vận hành trung thực được lưu tại [`docs/RELEASE-NOTES-v1.2.0.md`](RELEASE-NOTES-v1.2.0.md) (`docs/RELEASE-NOTES-v1.2.0.md`).

### 6.1. Chuẩn bị phiên bản `1.2.0-rc.1` và `1.2.0` bằng `prepare-v1-release.mjs`

```sh
# Xem trước chỉ đọc (--dry-run) cho ứng viên 1.2.0-rc.1 (dist-tag next) và bản 1.2.0 (dist-tag latest)
node tools/release/prepare-v1-release.mjs --target 1.2.0-rc.1 --dry-run
node tools/release/prepare-v1-release.mjs --target 1.2.0 --dry-run

# Áp nâng phiên bản đồng bộ trên nhánh phát hành cô lập
node tools/release/prepare-v1-release.mjs --target 1.2.0 --write
```

### 6.2. Xem trước chỉ đọc kế hoạch tĩnh `apply-plan` và trình tự cắt bản hậu Soak `72-hour`

Cửa sổ Soak `v1.1.0` kéo dài `72-hour` (`2026-12-06 15:57:57 UTC+7 -> 2026-12-09 16:00:00 UTC+7`). Trước mốc đánh giá `2026-12-09 16:00:00 UTC+7`, mọi nhánh chuẩn bị phát hành giữ trạng thái Draft PR, không hợp nhất sớm, không gỡ cờ `pre-release` trên `v1.1.0`, và chỉ chạy xem trước chỉ đọc:

```sh
# Xem trước chỉ đọc kế hoạch tĩnh (0 ghi CSDL, 0 tạo bản sao lưu)
routersync apply-plan --file <plan.json> --expected-plan-hash <64-hex>
```

Trình tự thực hiện bởi chủ dự án sau khi cửa sổ Soak `72-hour` kết thúc đạt yêu cầu tại `2026-12-09 16:00:00 UTC+7`:

1. Gỡ cờ `pre-release` trên bản phát hành GitHub `v1.1.0`.
2. Hợp nhất PR tính năng `apply-plan` và PR chuẩn bị phát hành `v1.2.0` vào `main`.
3. Chờ `tick.lock` không tồn tại, chạy một lượt `pnpm build` duy nhất và kiểm tra đóng gói.
4. Gắn và đẩy từng tag đơn lẻ tường minh để cắt bản `v1.2.0` ở chế độ GitHub `pre-release`:
   ```sh
   # Tùy chọn ứng viên phát hành (dist-tag next)
   git tag -a v1.2.0-rc.1 -m "Release v1.2.0-rc.1"
   git push origin v1.2.0-rc.1

   # Phát hành tag v1.2.0 đơn lẻ tường minh
   git tag -a v1.2.0 -m "Release v1.2.0"
   git push origin v1.2.0
   ```
5. Chủ dự án trực tiếp chạy lệnh tương tác trên TTY thật (nhập số nguyên tổng bước gỡ theo cổng `R5` và từ khóa `"chay"`):
   ```sh
   routersync apply-plan --file <plan.json> --expected-plan-hash <64-hex> --apply
   ```
6. Theo dõi ổn định 24 giờ hậu áp kế hoạch trước khi chuyển `v1.2.0` sang bản chính thức (GA) và xuất bản npm.
