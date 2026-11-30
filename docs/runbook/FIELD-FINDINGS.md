# Sổ Tay Phân Loại & Xử Lý Phát Hiện Thực Địa (`FIELD-FINDINGS`)

- **Phục vụ:** `S9`, `S10` — Quy trình chuẩn tiếp nhận, phân loại và chuyển hóa dữ liệu từ gói `routersync field-report` thành vé sửa lỗi có kiểm chứng.

## 1. Quy trình phối hợp 4 bước (`Owner -> Data-AI -> Engineer -> QA -> Ops`)

1. **Chia sẻ gói dữ liệu đã khử nhạy cảm (`Owner`):**
   - Chủ dự án xuất gói báo cáo ra thư mục ngoài `<STATE_DIR>` và gửi đường dẫn hoặc tệp nén của thư mục xuất (tối đa `8` tệp) cho đội phụ trách:
   ```bash
   routersync field-report -c "<DUONG_DAN_ROUTERSYNC_YAML>" --state-dir "<STATE_DIR>" --out "<THU_MUC_XUAT>/dot-kiem-tra" --json
   ```
2. **Phân loại bắt buộc 3 nhóm (`Data-AI`):**
   - `Data-AI` đọc `summary.json`, `anomalies.json`, `providers.json`, `models.json` và đối chiếu từng mã bằng chứng `evt-XXXX` trong `timeline.jsonl`.
   - Mọi mục trong `anomalies.json` **bắt buộc** được xếp vào đúng **1 trong 3 nhóm**:
     - `ROUTERSYNC_BUG` — Lỗi logic, tính toán sai ngưỡng, phân tích sai trạng thái hoặc rò rỉ/hiệu năng của chính RouterSync.
     - `UPSTREAM_PROVIDER_OR_ROUTER` — Lỗi từ phía nhà cung cấp hoặc router (ví dụ: giới hạn `429`, từ chối phương thức `405`, danh mục router chưa đồng bộ kịp).
     - `UNDOCUMENTED_VALID_BEHAVIOR` — Hành vi bảo vệ đúng thiết kế của hệ thống (ví dụ: chặn gỡ tự động khi vượt trần co rút `10%` `COMBO_SHRINK_CAP_BLOCKED`) nhưng cần bổ sung giải thích vào sổ tay vận hành.
3. **Mở vé sửa lỗi theo chuẩn Red-First từ dòng dữ liệu thật (`Data-AI -> Engineer`):**
   - Mọi mục mang nhãn `ROUTERSYNC_BUG` phải mở thành vé riêng kèm trích dẫn nguyên văn bản ghi `evt-XXXX` từ `timeline.jsonl` / `anomalies.json`.
   - **Engineer** viết bài kiểm thử **Red-First** tái hiện lỗi trực tiếp từ dòng dữ liệu thực địa đó (chứng minh test đỏ trước khi sửa, xanh sau khi sửa, kèm kiểm thử đột biến).
4. **Kiểm toán độc lập & đóng vòng RACI (`Engineer -> QA -> Ops`):**
   - **Engineer (`R`):** Tái hiện Red-First từ dữ liệu `field-report`, sửa tối thiểu đúng phạm vi, chạy đủ cổng kiểm chứng phát hành.
   - **QA (`V`):** Checkout sạch độc lập, chạy bộ kiểm thử đối kháng và đột biến độc lập xác nhận lỗi không tái phát.
   - **Ops (`O`):** Theo dõi CI nhánh chính xanh ngay lần đầu và cập nhật trạng thái đợt thử nghiệm để chủ dự án quyết định giữ bậc hay lên bậc theo `docs/runbook/FIELD-TEST-LADDER.md`.

---

## 2. Mẫu Bảng Tổng Hợp Phát Hiện (`Findings Summary Table`)

| Đợt / Ngày | Mã sự kiện (`timeline.jsonl`) | Mã bất thường (`anomalies.json`) | Đối tượng (`subject`) | Phân loại (`Data-AI`) | Hành động / Mã vé | Trạng thái |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `bac0-ngay2` | `evt-0006`, `evt-0007` | `MODEL_FLAPPING` | `model:openai/model-x` | `UPSTREAM_PROVIDER_OR_ROUTER` | Giữ cổng chờ 24h & 3 chu kỳ; theo dõi thêm | Đã xác minh |
| `bac0-ngay4` | `evt-0013` .. `evt-0016` | `PROVIDER_ERROR_OR_UNVERIFIABLE_HIGH` | `provider:custom-gw` | `UPSTREAM_PROVIDER_OR_ROUTER` | Gateway trả `405`; giữ nguyên `UNVERIFIABLE != ABSENT` | Đã xác minh |
| `bac2-lan1` | `evt-0022` | `COMBO_SHRINK_CAP_BLOCKED` | `combo:omni/rs-main` | `UNDOCUMENTED_VALID_BEHAVIOR` | Trần 10% hoạt động đúng; chủ dự án duyệt tay nếu muốn gỡ | Hoàn tất |
| `bac2-lan2` | `evt-0025` | `PROVIDER_ROUTER_LIST_MISMATCH` | `provider:openai` | `ROUTERSYNC_BUG` | Mở vé `RS-FIELD-01` (tái hiện Red-First) | Đang xử lý |

---

## 3. Mẫu Vé Sửa Lỗi `ROUTERSYNC_BUG` (Kèm Khối Tái Hiện Red-First)

```markdown
### [RS-FIELD-<SO_THU_TU>] <Tóm tắt ngắn gọn lỗi thực địa>

- **Phân loại (`Data-AI`):** `ROUTERSYNC_BUG`
- **Gói báo cáo nguồn:** `<ten-thu-muc-field-report>` (đã khử nhạy cảm 2 tầng)
- **Tệp nguồn & Mã bằng chứng:** `<sourceFile>` / `timeline.jsonl` (`<evt-XXXX>`)
- **Mức độ nghiêm trọng:** `<critical | high | warn>`
- **Chuỗi RACI:** `Data-AI (Phân loại) -> Engineer (Thực thi Red-First) -> QA (Kiểm toán độc lập) -> Ops (CI & Đóng vé)`

#### Dữ liệu thực địa trích xuất (Đã khử nhạy cảm)
- Dòng `timeline.jsonl`: `<dán nguyên văn dòng JSON evt-XXXX>`
- Mục `anomalies.json`: `<dán nguyên văn object bất thường tương ứng>`

#### Yêu cầu kiểm thử Red-First bắt buộc
1. Nạp trực tiếp dòng dữ liệu `<evt-XXXX>` ở trên làm fixture đầu vào trong `os.tmpdir()`.
2. Chứng minh bài kiểm thử thất bại (Red) trước khi sửa mã nguồn.
3. Sửa lỗi tối thiểu, chứng minh bài kiểm thử xanh (Green) và diệt đột biến hồi quy.
```

---

## 4. Hiệu Đính Nhãn Phân Loại Ngày 0 (`C51`/`C53` Offline Replay Reclassification)

Sau khi đóng vòng sửa lỗi `RS-FIELD-02` và `RS-FIELD-03` (chuyển từ bản dựng `0239c42` sang `e242959`), phép chiếu lại ngoại tuyến tất định 2 tầng (`0` cuộc gọi mạng thực, `0` thao tác ghi vào `<STATE_DIR>`) kết hợp đối chiếu danh mục chuẩn thực địa đã tách bạch chính xác tác động của từng vé, hiệu đính lại nhãn phân loại Ngày 0 và phát hiện thêm vé `RS-FIELD-04`:

### 4.1. Bảng Đối Chiếu Nhãn Cũ — Nhãn Mới (`Day-0 Reclassification`)

| Nhóm đối tượng (ẩn danh) | Mã bất thường (`anomalies.json`) | Nhãn cũ Ngày 0 (`old label`) | Nhãn mới sau kiểm chứng (`new label`) | Bằng chứng replay ngoại tuyến (`offline replay evidence`) |
| :--- | :--- | :--- | :--- | :--- |
| Bước model `M01` trên nhà cung cấp `P01` (`9` combo `C01..C09`) | `COMBO_MODEL_MISSING_FROM_CATALOGS` | `ROUTERSYNC_BUG` (`RS-FIELD-03`) | `CHET_THAT` — `UPSTREAM_PROVIDER_OR_ROUTER` | `RS-FIELD-03` làm thay đổi `0` trường hợp (`9 -> 9` combo qua cả 4 lượt `B0..B3`). Kiểm tra chỉ đọc cơ sở dữ liệu router xác nhận `M01` vắng mặt thật sự trên cả danh mục nhà cung cấp (`74` model) lẫn danh mục khai báo trực tiếp `customModels` (`6` model, `0` khớp) — tham chiếu combo cũ chưa dọn. |
| Bước model `M15` trên nút tùy chỉnh `P22` (`16` combo Ngày 0) | `COMBO_MODEL_MISSING_FROM_CATALOGS` -> `PROVIDER_ROUTER_LIST_MISMATCH` | `ROUTERSYNC_BUG` (`RS-FIELD-03`) | Đã đóng ở `RS-FIELD-03`; phần lệch còn lại thuộc `UPSTREAM_PROVIDER_OR_ROUTER` (`warn`) | `RS-FIELD-03` nối khớp `ProviderTarget.id` + `canonicalPrefix` trong `readDirectRouterModelsFor`, nạp `routerModels` cho `P22` (`null -> 7`), gỡ `M15` khỏi cảnh báo thiếu danh mục (`16 -> 0` combo; giảm `16 -> 9` combo khi chạy cô lập ở `B2`) và chuyển sang cảnh báo lệch danh mục `PROVIDER_ROUTER_LIST_MISMATCH` mức `warn`. |
| Bước model `M04` trên `P09` (`16` combo `C01..C16`) cùng `M02, M03` trên `P09` trong `models.json` | `COMBO_MODEL_MISSING_FROM_CATALOGS` (`16` combo) & `PROVIDER_ROUTER_LIST_MISMATCH` (`P09`) | Đang ẩn dưới `UNVERIFIABLE` ở Ngày 0 (tạm gộp vào `UPSTREAM_PROVIDER_OR_ROUTER` ngay sau cutover `RS-FIELD-02`) | `CON_SONG_BAO_DONG_GIA` — `ROUTERSYNC_BUG` (`RS-FIELD-04`) | Sau khi `RS-FIELD-02` mở khóa xác minh `200 OK` cho `P09` (`65` model), đối chiếu thực địa xác nhận endpoint `/models` của `P09` trả tiền tố không gian tên `models/<id>` cho cả `65/65` model trong khi bước combo và danh sách router lưu `<id>` trần (`step-exists.ts` đã chuẩn hóa tiền tố `models/` nhưng `tick.ts` và `field-report` chưa đồng bộ). Đã mở vé `RS-FIELD-04` (`#92`, đi qua chuỗi RACI `Data-AI -> Engineer -> QA -> Ops`): phép chiếu lại ngoại tuyến xác nhận `M02, M03, M04` chuyển `ABSENT -> PRESENT` (`l1Exists: true, absenceCount: 0`; còn `0` báo động giả), `ABSENT` trong combo giảm `15 -> 12`, lượt bước thiếu trong `COMBO_MODEL_MISSING_FROM_CATALOGS` giảm `45 -> 29` và `onlyInRouterCount` của `P09` giảm `37 -> 2`. |
| Các bước model `M13` (`P21`, `16` combo `C01..C16`), `M08` & `M11` (`P21`, `2` combo `C17..C18`) cùng `M05` (`P18`) và `M06, M07, M09, M10, M12, M14` (`P21`) | `COMBO_MODEL_MISSING_FROM_CATALOGS` (`18` combo vẫn còn bước chết thật sau `RS-FIELD-04`) | Đang ẩn dưới `UNVERIFIABLE` ở Ngày 0 | `CHET_THAT` — `UPSTREAM_PROVIDER_OR_ROUTER` | Lộ diện hợp lệ sau khi `RS-FIELD-02` mở khóa xác minh `200 OK` cho `P21` (`440` model). Đối chiếu độc lập xác nhận toàn bộ các bước model này thực sự không còn tồn tại trên danh mục chuẩn của nhà cung cấp (tham chiếu combo cũ cần chủ dự án dọn dẹp). |

### 4.2. Tóm Tắt Bằng Chứng Replay Ngoại Tuyến 2 Tầng (`0239c42` -> `e242959` -> `RS-FIELD-04`)

1. **Tầng A (`field-report` thuần trên dòng `tick.log` Ngày 0 đã ghi):**
   - Kết quả xuất `summary.json`, `anomalies.json` (`37` bất thường: `20` `PROVIDER_ERROR_OR_UNVERIFIABLE_HIGH`, `1` `PROVIDER_ROUTER_LIST_MISMATCH`, `16` `COMBO_MODEL_MISSING_FROM_CATALOGS`), `providers.json` (`25` nhà cung cấp) và `models.json` (`1.720` bước model: `721 PRESENT`, `994 UNVERIFIABLE`, `5 ABSENT`) **đồng nhất tuyệt đối `100%`** giữa `0239c42` và `e242959`.
   - Nguyên nhân kỹ thuật: cả `RS-FIELD-02` (`findProviderRegistryFile`) lẫn `RS-FIELD-03` (`readDirectRouterModelsFor`) đều thực thi ở pha thu thập của lệnh `tick`, trong khi bản ghi `tick.log` Ngày 0 đã cố định trạng thái `scannedModels: null` và `routerModels: null`.
2. **Tầng B (`tick` + `field-report` thiết kế nhân tố `2x2` và kiểm chứng sau sửa lỗi từ thư mục ngoài repo):**
   - **Đối chuẩn gốc (`B0` tại `0239c42` so với bản ghi Ngày 0):** Khớp bit-for-bit `37/37` bất thường và `1.720/1.720` bước model (`721 PRESENT`, `994 UNVERIFIABLE`, `5 ABSENT`).
   - **Tác động tách riêng của `RS-FIELD-02` (`7` nhà cung cấp `P05, P07, P09, P10, P12, P14, P21`):** Mở khóa xác minh `200 OK` cho `4` nhà cung cấp (`P07, P09, P10, P21`), kéo `PROVIDER_ERROR_OR_UNVERIFIABLE_HIGH` giảm `20 -> 16`, tăng `PROVIDER_ROUTER_LIST_MISMATCH` thêm `+4`, chuẩn hóa mã trạng thái của `3` nhà cung cấp (`P05`: `unknown-prefix -> missing-param`; `P12`: `key-encrypted -> SHRINK-GUARD-BLOCKED`; `P14`: `unknown-prefix -> SHRINK-GUARD-BLOCKED`), nâng tổng model xác minh `PRESENT` từ `721 -> 1.274` và làm lộ diện `4` bước model thiếu trong combo (`M04, M08, M11, M13`, đưa `COMBO_MODEL_MISSING_FROM_CATALOGS` từ `16 -> 18` combo với `45` lượt bước thiếu), trong đó `M08, M11, M13` (`P21`) là bước chết thật (`CHET_THAT`) còn `M04` (cùng `M02, M03` trong `models.json`) trên `P09` làm lộ diện lỗi lệch tiền tố không gian tên `models/` của RouterSync (`RS-FIELD-04`).
   - **Tác động tách riêng của `RS-FIELD-03` (`3` nhà cung cấp `P11, P22, P24`):** Sửa đúng nhánh biên đọc `routerModels` cho nút tùy chỉnh (`null -> 155, 7, 80`; tăng `PROVIDER_ROUTER_LIST_MISMATCH` thêm `+2` tại `P22`, `P24`) và gỡ `M15` khỏi cảnh báo thiếu danh mục, **nhưng không giải thích `M01` (`CHET_THAT` trên `P01`) và để lộ riêng lỗi tiền tố `models/` trên `P09` cần xử lý ở vé `RS-FIELD-04`**.
   - **Kiểm chứng ngoại tuyến vé `RS-FIELD-04` (`#92`, theo chuỗi RACI `Data-AI -> Engineer -> QA -> Ops`):** Chạy lại trên đúng hạt giống trước Ngày 0 (`0` kết nối mạng thực, `0` thao tác ghi vào `<STATE_DIR>` thật, đối chuẩn `e242959` khớp `100%`), chuẩn hóa tiền tố đầu `models/` đưa cả `M02, M03, M04` trên `P09` chuyển `ABSENT -> PRESENT` (`l1Exists: true, absenceCount: 0`, còn `0` mục `CON_SONG_BAO_DONG_GIA`), nâng tổng bước `PRESENT` từ `1.274 -> 1.310` (`41 -> 44` trong combo), giữ nguyên `UNVERIFIABLE` `906 -> 906`, giảm `ABSENT` từ `117 -> 81` (`15 -> 12` trong combo, `102 -> 69` ngoài combo), kéo tổng lượt bước thiếu trong `18` cảnh báo `COMBO_MODEL_MISSING_FROM_CATALOGS` giảm `45 -> 29` (chỉ còn `4` bước `CHET_THAT`: `M01, M08, M11, M13`) và giảm `onlyInRouterCount` của `P09` từ `37 -> 2`.

---

## 5. Xử Lý `unknown-prefix` (`Prefix Missing From Registry`) & Khai Báo `<STATE_DIR>/providers.local.yaml`

### 5.1. Ý Nghĩa Chẩn Đoán & Hai Nguyên Nhân Gốc Của Mã `unknown-prefix`

- Khi một mục `PROVIDER_ERROR_OR_UNVERIFIABLE_HIGH` trong `anomalies.json` hoặc `providers.json` ghi nhận `errorCodes: { "unknown-prefix": N }`, đó **không phải** sự cố mạng, xác thực hay giới hạn tốc độ (`401`/`403`/`429`/`5xx`) từ phía nhà cung cấp, mà rơi vào **1 trong 2 nguyên nhân cấu hình** (đã xác minh trên `5` mục `unknown-prefix` / `41` bước model của đợt đối chiếu `C53`):
  1. **Khoảng trống bảng ánh xạ prefix thực sự (`4` nhà cung cấp / `37` bước model trong đợt `C53`):** Kết nối nhà cung cấp đang hoạt động trên router nhưng prefix chưa có URL gốc `/models` trong `registry/providers.yaml` công khai lẫn `<STATE_DIR>/providers.local.yaml` cục bộ. Khắc phục bằng cách bổ sung ánh xạ vào `<STATE_DIR>/providers.local.yaml` theo mục `5.3` (hoặc đề xuất PR lên `registry/providers.yaml` nếu là nhà cung cấp công khai).
  2. **Tiền tố combo mồ côi thiếu dòng kết nối trên router (`1` tiền tố / `4` bước model trong đợt `C53`):** Tiền tố đã được khai báo trong bảng ánh xạ (kể cả trong `<STATE_DIR>/providers.local.yaml`), nhưng trên chính router chứa combo lại không có bản ghi kết nối nhà cung cấp tương ứng nên trình thu thập không có thông tin kết nối trên router đó. Khắc phục bằng cách tạo kết nối nhà cung cấp còn thiếu trên router hoặc dọn bước model mồ côi khỏi combo; chỉ chỉnh sửa `providers.local.yaml` sẽ không làm hết cảnh báo này.
- Theo bất biến an toàn `UNVERIFIABLE != ABSENT`, mọi bước model thuộc nhà cung cấp mang mã `unknown-prefix` được giữ nguyên ở trạng thái `UNVERIFIABLE` và **tuyệt đối không bị gỡ tự động** khỏi combo khi chạy ở các bậc thực thi.

### 5.2. Thứ Tự Nạp & Điều Kiện Bảo Mật `Z1`

Hàm `loadProviderRegistry` hợp nhất bảng ánh xạ công khai (`registry/providers.yaml`) với tệp mở rộng cục bộ nằm ngoài Git theo thứ tự ưu tiên của `findLocalProviderRegistryFile`:

1. Đường dẫn tệp truyền tường minh qua tham số tùy chọn nội bộ (khi gọi từ bộ kiểm thử hoặc API).
2. Biến môi trường `ROUTERSYNC_PROVIDERS_LOCAL` (hoặc bí danh tương thích `ROUTERSYNC_LOCAL_REGISTRY`).
3. `<STATE_DIR>/providers.local.yaml` (hoặc `<STATE_DIR>/providers.local.yml`, trong đó `<STATE_DIR>` lấy từ `ROUTERSYNC_STATE_DIR`, mặc định `~/.routersync`).

> [!IMPORTANT]
> **Điều kiện bảo mật `Z1` (Chống chiếm quyền điều hướng thông tin xác thực — `Credential Redirection`):**
> - RouterSync **cấm dò ngược thư mục làm việc hiện tại (`cwd` walk-up)** khi tìm `providers.local.yaml`, ngăn kho mã không tin cậy tự tiêm endpoint giả mạo.
> - Tệp cục bộ **chỉ được phép bổ sung prefix mới**, không được ghi đè bất kỳ khóa nào đã tồn tại trong `providers` hoặc `alias` của `registry/providers.yaml` công khai. Mọi mục trùng khóa công khai sẽ bị loại bỏ kèm cảnh báo `Local provider override rejected` / `Local alias override rejected`.

### 5.3. Cấu Trúc YAML Phẳng 2 Cấp Của `<STATE_DIR>/providers.local.yaml`

Bộ phân tích `parseYamlRegistry` đọc cấu trúc YAML phẳng 2 cấp (không phụ thuộc thư viện ngoài, thụt lề `2` dấu cách cho từng cặp `khoa: gia_tri`):

```yaml
# <STATE_DIR>/providers.local.yaml — Lưu cục bộ ngoài Git, không chứa khóa bí mật (API key)
version: 1
providers:
  custom-gw: https://api.custom-gw.example/v1
  partner-node: https://api.partner-node.example/openai/v1
alias:
  cgw: custom-gw
noKeyPublic:
  - partner-node
officialSources:
  custom-gw: https://docs.custom-gw.example/models
```

### 5.4. Khi Nào Giữ Cục Bộ vs Khi Nào Đề Xuất Lên `registry/providers.yaml` Công Khai

- **Giữ trong `<STATE_DIR>/providers.local.yaml`:** Prefix nội bộ, cổng proxy riêng của cá nhân/doanh nghiệp, địa chỉ mạng nội bộ hoặc nút tùy chỉnh đặt tên riêng theo từng môi trường router.
- **Mở PR bổ sung vào `registry/providers.yaml` công khai:** Nhà cung cấp AI công khai có endpoint `GET /models` chuẩn tương thích OpenAI ổn định và có trang tài liệu danh mục chính thức để điền vào `officialSources` (không chứa tên miền riêng tư hay thông tin định danh cá nhân).

### 5.5. Lệnh Kiểm Chứng Chỉ Đọc Sau Khi Khai Báo

Chạy kiểm tra ở chế độ chỉ đọc để xác nhận prefix hết trạng thái `unknown-prefix` mà không ghi đè cấu hình router:

```bash
# 1. Kiểm tra trạng thái nạp bảng ánh xạ và kết nối tổng thể
routersync doctor -c "<DUONG_DAN_ROUTERSYNC_YAML>" --json

# 2. Chạy thử 1 chu kỳ quan sát sang thư mục trạng thái tạm và xuất báo cáo kiểm chứng
routersync tick -c "<DUONG_DAN_ROUTERSYNC_YAML>" --state-dir "<STATE_DIR_TAM>" --mode observe --json
routersync field-report -c "<DUONG_DAN_ROUTERSYNC_YAML>" --state-dir "<STATE_DIR_TAM>" --out "<THU_MUC_XUAT>/kiem-tra-prefix" --json
```
