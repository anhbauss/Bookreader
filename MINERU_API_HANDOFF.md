# Bàn giao triển khai MinerU API và kiểm tra lỗi

File này dành cho agent tiếp theo chạy, kiểm tra và sửa lỗi của luồng import PDF qua MinerU API trong BookGraph. Đọc mã nguồn hiện tại trước khi sửa: workspace có các thay đổi khác đang diễn ra, nên kết quả kiểm tra ghi dưới đây là kết quả của lượt triển khai trước, không thay thế việc chạy lại trên trạng thái mới nhất.

## Yêu cầu đã chốt với user

- User dùng API token MinerU riêng, nhập lần đầu và lưu để dùng lại.
- Chọn PDF trong app; app tự upload, theo dõi parse, tải kết quả và tạo sách trong thư viện.
- Các thao tác tự động chạy bằng code, không dùng AI agent điều khiển trình duyệt và không phát sinh token LLM để điều khiển.
- Giữ luồng nhập kết quả MinerU Web thủ công làm phương án dự phòng.
- Khi gặp lỗi hoặc mở lại app, tiếp tục tác vụ cũ và giữ lại các batch đã hoàn thành.
- Token MinerU phải tách khỏi khóa dịch sách.

## Những file thuộc phần triển khai này

Đường dẫn tính từ thư mục gốc repo:

| File | Vai trò |
| --- | --- |
| `bookgraph/src/bookgraph/mineru_cloud.py` | Adapter MinerU cloud, upload, polling, tải ZIP, kiểm tra kết quả, lưu trạng thái và build sách |
| `bookgraph/tests/test_mineru_cloud.py` | Kiểm thử backend và các tình huống hồi quy |
| `fumadocs-editor-dev/apps/reader/src/library/mineru-import.tsx` | Dialog token, tiến độ, retry và chuyển sang nhập thủ công |
| `fumadocs-editor-dev/apps/reader/src/library/mineru-import.test.tsx` | Kiểm thử dialog, polling và race condition khi đọc token |
| `fumadocs-editor-dev/apps/reader/src/library/library-page.tsx` | Nối Add a book và Parse document vào dialog import |
| `fumadocs-editor-dev/apps/reader/src/desktop.ts` | Kiểu dữ liệu và lời gọi Tauri cho token/import |
| `fumadocs-editor-dev/apps/reader/src/library/library.css` | Cuộn dialog, hiển thị thông báo lỗi/trạng thái |
| `fumadocs-editor-dev/apps/reader/src-tauri/src/main.rs` | Lưu token trong keyring, chạy worker ngoài UI thread, mở trang token |
| `scripts/release/service_entry.py` | Thêm entry point `--desktop-mineru-step` cho service đóng gói |
| `bookgraph/docs/design/mineru-cloud-import.md` | Tài liệu thiết kế của luồng này |

Một số file trong bảng đã có code trước đó và còn có thay đổi của công việc khác. Không quy toàn bộ diff của chúng cho phần MinerU. Đặc biệt, Rust host, desktop API và service entry có thể đã được chỉnh tiếp cho luồng reader/MCP.

Các module có sẵn được tái sử dụng: `mineru_assisted.py`, `mineru_reading_source.py`, `cli/mineru_assist.py` và parser/segmenter của BookGraph. Việc chuẩn bị PDF hiện vẫn chia batch tối đa 200 trang.

## Luồng xử lý hiện tại

1. Add a book gọi `prepareMinerUBook`, tạo workspace và các PDF batch.
2. App mở dialog `MinerUImport`. Nếu đã có token thì bắt đầu tự động; nếu chưa thì yêu cầu user nhập token.
3. Tauri chạy worker Python cho từng bước bằng `import_mineru_step`.
4. Worker xin URL upload, PUT PDF, polling tác vụ, tải ZIP và chuẩn hóa kết quả.
5. Sau khi mọi batch đã được kiểm tra và tải xong, worker gọi `build_reading_workspace`.
6. Khi worker trả `ready`, Library rescan và hiển thị sách để đọc.

Trong development, host chạy `uv ... python -m bookgraph.mineru_cloud`. Bản đóng gói gọi service với `--desktop-mineru-step`.

Request từ Rust được gửi qua stdin dưới dạng JSON UTF-8 với `workspace`, `token` và `retry`. Python đọc `sys.stdin.buffer`. Response JSON chứa `status`, `message`, `completedBatches`, `totalBatches`; lỗi trả trường `error` và exit code khác 0.

Status hiện có: `uploaded`, `running`, `downloaded`, `failed`, `ready`. Dialog chờ 5 giây giữa các lần polling đang xử lý; sau upload/download thì chuyển bước sau khoảng 250 ms. Đóng dialog dừng việc lên lịch gọi bước tiếp theo; tác vụ đã gửi lên MinerU vẫn có thể tiếp tục ở phía dịch vụ. Mở Parse document để tiếp tục kiểm tra và nhận kết quả.

### API và định dạng kết quả

- Base URL: `https://mineru.net/api/v4`.
- `POST /file-urls/batch`: xin signed upload URL, chọn model `vlm`, bật công thức và bảng; code hiện đặt `language: en`.
- `PUT <signed URL>`: gửi PDF, không gửi kèm Authorization của API.
- `GET /extract-results/batch/{remote_id}`: lấy trạng thái và URL ZIP.
- ZIP phải có đúng một layout JSON được nhận diện (`layout.json`, `middle.json` hoặc tên kết thúc bằng `_middle.json`) và đúng một file Markdown.
- JSON phải có `pdf_info`; adapter chưa tự chuyển đổi mọi schema MinerU khác.
- ZIP gốc được giữ để pipeline hiện có lấy ảnh; Markdown và JSON được đưa vào bộ build đang có.

Tài liệu chính thức đã dùng khi triển khai: <https://mineru.net/doc/docs/index_en/>. Đối chiếu lại khi kiểm tra live, vì dịch vụ có thể thay đổi.

### Token và trạng thái lưu trên máy

- Keyring service: `com.bookgraph.reader`; account: `mineru-api-token`.
- Có xem trạng thái cấu hình, thay token, xóa token. Frontend chỉ nhận trạng thái và suffix đã che, trừ token user đang trực tiếp nhập.
- Token không được đưa vào argv hay checkpoint. Signed upload URL còn chờ upload có được lưu trong checkpoint; URL này cũng cần được che khi chia sẻ log.
- `mineru/manifest.json`: các batch, tên file và khoảng trang gốc.
- `mineru/cloud-state.json`: tác vụ từ xa, trạng thái upload/download, `validated_pages`, cờ `ready`.
- `mineru/cloud.lock`: khóa hệ điều hành để ngăn import đồng thời cùng workspace.
- `mineru/downloads/batch-XXX.cloud.zip`: ZIP đã tải.
- `mineru/normalized/batch-XXX/`: `middle.json`, `full.md`, `images.zip` cho pipeline build.
- Checkpoint được ghi qua file tạm rồi rename; trên POSIX đặt quyền owner-only. Khóa sử dụng `fcntl` trên Unix, `msvcrt` trên Windows.

## Bốn lỗi đã phát hiện và sửa

### 1. Báo hoàn tất dù thiếu trang

Trước sửa: mô phỏng PDF 2 trang nhưng API trả một trang, app vẫn build và báo `ready`.

Đã thêm `_validate_pages`: số trang phải bằng `end_page - start_page + 1`; `page_idx` phải là số nguyên thực sự, theo đúng dãy từ 0 đến N trừ 1. Không chấp nhận bool, thiếu index, index trùng, vượt khoảng hoặc sai thứ tự. Kiểm tra diễn ra trước khi xuất normalized result và đặt `done`.

Checkpoint cũ có `done` nhưng chưa có `validated_pages` cũng được kiểm tra trước khi tái sử dụng; cờ `ready` cũ không được bỏ qua bước này.

Test bao phủ kết quả thiếu/sai trang, batch đủ 2 trang build thành công và checkpoint cũ không vượt qua kiểm tra thiếu trang.

### 2. Đường dẫn có dấu bị hỏng trên Windows

Trước sửa: Rust gửi UTF-8 nhưng Python đọc text stdin theo code page mặc định. Mô phỏng cp1252 làm đường dẫn `C:/Users/Bảo/Books/Sách` bị sai.

Đã đổi worker sang đọc JSON từ `sys.stdin.buffer`. Test dùng TextIOWrapper cp1252 bao quanh dữ liệu UTF-8 và xác nhận đường dẫn vẫn đúng.

Đây là test mô phỏng encoding; chưa chạy end-to-end trên Windows thật. Cần kiểm tra thêm đường dẫn, nội dung Markdown và keyring trên hệ điều hành đích.

### 3. Đã chọn thủ công nhưng API vẫn tự chạy

Trước sửa: user chọn nhập thủ công trong lúc app chờ đọc keyring; khi kết quả đọc token về, callback tự bật import API.

Đã thêm ref `manualMode` để callback kiểm tra lựa chọn mới nhất; effect polling cũng kiểm tra `manual`. Khi chuyển chế độ thì dừng chạy tự động. Chuyển lại API sau tình huống này cần bấm Resume import.

Test trì hoãn kết quả đọc token, chọn thủ công, trả token cấu hình xong và xác nhận không có lời gọi import. Sau đó chuyển lại API và bấm Resume để xác nhận vẫn khởi động được.

### 4. Upload lại sau khi mất acknowledgement

Trước sửa: nếu PUT thành công nhưng app dừng trước khi ghi `uploaded`, sau 23 giờ code bỏ tác vụ cũ và tạo upload mới mà không hỏi trạng thái cũ.

Đã thêm `_poll_job` và bước đối chiếu trước khi upload lại đối với job đã lưu nhưng chưa có `uploaded`:

- Nếu remote đang xử lý hoặc đã hoàn tất, phục hồi trạng thái upload và tiếp tục tác vụ đó.
- Chỉ xin URL thay thế khi remote xác nhận `waiting-file` và URL cũ đã vượt ngưỡng hết hạn cục bộ 23 giờ.
- Nếu mạng lỗi, kết quả chưa xuất hiện hoặc trạng thái không xác định, giữ job cũ; không tự tạo bản sao.
- Remote `failed` được lưu để user chủ động Retry; các batch đã hoàn tất vẫn được giữ.

Test bao phủ URL còn hạn/hết hạn, trạng thái pending/running/converting/uploading/done, xác nhận waiting-file trước khi thay URL và trường hợp chưa xác định được trạng thái remote.

## Kiểm tra đã chạy ở lượt sửa bốn lỗi

- 30 test trong `tests/test_mineru_cloud.py` qua.
- Nhóm `tests/test_mineru*.py` và `tests/test_cli_mineru_assist.py`: 160 test qua.
- Toàn bộ frontend lúc đó: 133 test qua.
- Ruff và mypy cho module cloud qua.
- TypeScript check, Vite production build và `git diff --check` qua.
- Trước lượt sửa này, Rust `cargo check --offline` và `cargo test --offline` đã qua; một test tích hợp credential store được bỏ qua vì cần phiên đăng nhập OS. Lượt sửa bốn lỗi không sửa Rust.
- Vite có cảnh báo chunk lớn hơn 500 kB; build vẫn thành công.

Chưa dùng token thật để gọi MinerU; chưa kiểm tra đầy đủ keyring, đóng/mở app và ZIP thật trên các OS. Chưa đóng gói hoặc cài bộ cài mới cho thay đổi MinerU này. Không coi số test ở trên là xác nhận trạng thái repo mới nhất.

## Lệnh cho agent tiếp theo

### Cập nhật sau khi chạy thực tế

User đã nhập token thật và gặp thông báo chung `MinerU rejected access`.
Kiểm tra trực tiếp xác nhận API trả HTTP 200, tác vụ dừng ở `waiting-file`.
Phần upload dùng urllib tự thêm `Content-Type: application/x-www-form-urlencoded`,
làm thay đổi request tới signed OSS upload URL. Đã thêm `_SignedUploadHandler`
để bỏ header ngầm này, đồng thời tách thông báo lỗi API và file storage;
chỉ hiển thị mã XML lỗi nằm trong danh sách cho phép, không in chữ ký hoặc URL.

Test upload đã đổi sang kiểm tra request sau bước xử lý header của urllib,
thay vì mock ngay tại `urlopen` khiến bỏ sót lỗi. Đã thêm test phân biệt lỗi
`SignatureDoesNotMatch` với lỗi token. Sau sửa có 31 test cloud và 161 test
nhóm MinerU qua, Ruff và mypy qua. Service đóng gói đang chạy đã được cập nhật.
Đã upload thành công batch đầu tiên của sách thực tế; điều này chưa xác nhận
toàn bộ bốn batch và bước build cuối đã hoàn tất.

Không có token thật hoặc signed URL nào được ghi trong tài liệu này.

### Cập nhật xử lý nhiều batch

Scheduler đã đổi từ chờ từng batch sang giữ tối đa 3 remote job đang xử lý
(`MAX_INFLIGHT_BATCHES = 3`). Các bước upload vẫn stream từng file, nhưng batch
trước có thể được MinerU parse trong lúc app gửi batch sau. Khi đủ 3 job, worker
kiểm tra từng job và tải kết quả đã xong mà không chờ batch đầu hoàn tất. Slot
trống được dùng để gửi batch kế tiếp. Bước ghép sách vẫn theo thứ tự manifest.

Checkpoint cũ tiếp tục dùng được. Remote job failed không ngăn app tải các batch
khác; user Retry sẽ lưu `retry_requested` để lần lượt gửi lại các batch failed
qua nhiều lần gọi worker, vẫn giữ giới hạn 3 job. Response thêm `activeBatches`
và `maxConcurrentBatches`; message hiện có cũng hiển thị số batch đang xử lý,
nên frontend hiện tại có thể dùng ngay khi service đóng gói được cập nhật.

Test mới bao phủ gửi 3 batch trước khi chờ, không gửi batch thứ 4 khi đầy slot,
tải batch sau trước batch đầu, điền slot trống, ghép trang đúng thứ tự, tiếp tục
checkpoint tuần tự cũ và retry nhiều batch failed mà không gửi lại phần đã xong.

Đọc `bookgraph/AGENTS.md` và mọi instruction áp dụng trước. Từ thư mục gốc repo, dùng `git status --short` và kiểm tra diff để phân biệt thay đổi đang có. Không reset hoặc ghi đè phần việc khác.

Backend, nếu môi trường `.venv` hiện có dùng được:

```bash
cd bookgraph
.venv/bin/pytest tests/test_mineru_cloud.py -q
.venv/bin/pytest tests/test_mineru*.py tests/test_cli_mineru_assist.py -q
.venv/bin/ruff check src/bookgraph/mineru_cloud.py tests/test_mineru_cloud.py
.venv/bin/mypy src/bookgraph/mineru_cloud.py
```

Trên máy khác có thể dùng `uv run --extra dev --extra parsers` thay cho `.venv/bin/` khi cần tạo môi trường. Trên Windows, đường dẫn Python/pytest trong venv nằm dưới `Scripts`.

Frontend:

```bash
cd fumadocs-editor-dev/apps/reader
npm test -- src/library/mineru-import.test.tsx
npm test
npm run types:check
npm run build
```

Rust:

```bash
cd fumadocs-editor-dev/apps/reader/src-tauri
cargo check --offline
cargo test --offline
```

Máy hiện tại có Cargo tại `/home/trinh-quoc-bau/.cargo/bin/cargo`; nếu shell không tìm thấy `cargo`, gọi đường dẫn đó. `--offline` yêu cầu dependency đã có trong cache.

Chạy desktop development từ thư mục reader:

```bash
npm run tauri -- dev
```

Cần Rust/Tauri system dependencies, Node dependencies và `uv`. Tauri config hiện tự chạy Vite qua `beforeDevCommand`. Browser preview đơn thuần không chạy được luồng import native/keyring. Onboarding hiện tại của app có thể yêu cầu cấu hình dịch trước khi vào Library; đó là luồng riêng đã có.

## Phạm vi kiểm tra và sửa tiếp

Ưu tiên chạy desktop thật bằng PDF thử nghiệm, token do user nhập trực tiếp trong app. Không ghi token thật vào test, tài liệu, command line hay log.

Các tình huống cần kiểm tra thực tế, chưa được coi là đã xác nhận:

1. Một PDF nhỏ và một sách nhiều batch: đọc đủ trang, đúng thứ tự, ảnh/công thức/bảng và nguồn tham chiếu còn đúng.
2. ZIP thật của model `vlm`: tên file, schema `pdf_info`, `page_idx` và heading có tương thích bộ build không.
3. Ngắt mạng ở upload, polling và download; mở lại app và tiếp tục. Kiểm tra remote trước khi tạo task mới.
4. Dừng app ngay sau PUT thành công nhưng trước khi lưu checkpoint; thử lại với cả URL còn hạn và hết hạn.
5. Token sai, hết hạn, quota/rate limit; thay/xóa token và thông báo trong dialog.
6. Windows với đường dẫn và nội dung có dấu; keyring và file lock thực tế. Kiểm tra encoding các chỗ đọc/ghi Markdown trong pipeline được tái sử dụng.
7. Một batch lỗi giữa sách: Retry chỉ xử lý phần lỗi, phần đã tải không mất.
8. Chuyển API/thủ công lúc keyring phản hồi chậm; không có tác vụ tự động chạy trái chế độ đã chọn.
9. Download/normalize/build bị gián đoạn: không để sách thiếu nội dung được báo ready; kiểm tra khả năng phục hồi cache hỏng và checkpoint cũ.
10. Batch vượt 200 MB, remote job không còn tồn tại, token thuộc tài khoản khác, remote phản hồi schema/trạng thái lạ: kiểm tra thông báo và khả năng tiếp tục. Đây là các ca cần đánh giá, không phải khẳng định mọi ca hiện có lỗi.
11. Bản service đóng gói có module cloud và entry point mới; thử cả build release, không chỉ development.

Khi tìm thấy lỗi, thêm test tái hiện trước, sửa tối thiểu đúng phạm vi và chạy lại kiểm tra liên quan. Giữ provenance và luồng import thủ công. Báo rõ lỗi đã sửa, file liên quan, kết quả kiểm thử và phần chưa kiểm tra với dịch vụ thật.

## Prompt có thể gửi cho agent tiếp theo

> Đọc `MINERU_API_HANDOFF.md` và các instruction áp dụng trong repo. Chạy kiểm tra luồng MinerU API import, tái hiện các lỗi còn lại và sửa chúng kèm test hồi quy. Giữ nguyên các thay đổi khác đang có trong workspace. Phân biệt kết quả mock với kiểm tra desktop/dịch vụ thật; không đưa token thật vào mã hoặc log. Hoàn thành các sửa chữa có thể làm trong repo và báo rõ những kiểm tra còn cần token hoặc môi trường OS thực tế.
