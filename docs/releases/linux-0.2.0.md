# BookGraph 0.2.0 — Linux

Bản phát hành Linux x86_64 gồm AppImage và gói Debian, đóng gói giao diện, Rust desktop host và dịch vụ Python.

## Thay đổi

- Chat OMP ngay trong màn hình đọc, sử dụng section hiện tại và văn bản được chọn làm ngữ cảnh.
- Lưu lịch sử hội thoại, tìm phiên theo sách, mở lại hoặc xóa phiên với bước xác nhận.
- Cải thiện streaming, hủy yêu cầu và thông báo timeout của agent.
- Giới hạn/phân trang nội dung section qua MCP để tránh đưa quá nhiều nội dung vào một lần gọi công cụ.
- Hiển thị Markdown và công thức trong câu trả lời; cải thiện LaTeX bị escape và công thức có tiếng Việt.
- Giảm cập nhật trạng thái không cần thiết khi đo kích thước công thức.
- Giữ các sửa lỗi UTF-8 khi nhập kết quả MinerU từ bản 0.1.7.
- Sửa truyền tham số bản dịch theo block qua MCP.

## Cài đặt

- AppImage: tải `BookGraph_0.2.0_amd64.AppImage`, cấp quyền thực thi và mở.
- Debian/Ubuntu: cài `BookGraph_0.2.0_amd64.deb` bằng trình quản lý gói.
- Bộ cài không chứa sách, cấu hình cá nhân hoặc API key. Giữ nguyên thư mục thư viện khi nâng cấp.
- Chức năng đọc/dịch đóng gói Python; không cần Python, Node hay uv trên máy người dùng. Nhập cấu hình AI của riêng bạn để dịch.
- Chat agent cần cài và cấu hình OMP riêng, đồng thời lệnh `omp` phải có trong PATH của ứng dụng. OMP không nằm trong bộ cài.

## Phạm vi phát hành

- Chỉ Linux x86_64; không có bộ cài Windows mới trong release này.
- Build cục bộ trên Ubuntu 26.04.1 LTS x86_64. Chưa xác nhận tương thích Ubuntu cũ hơn hoặc các bản phân phối Linux khác.
- AppImage có thể cần FUSE. Kiểm tra `SHA256SUMS.txt` và `BUILD-INFO.txt` đi kèm.
- Chưa kiểm thử thủ công toàn bộ luồng đọc, dịch và agent với API thật trên mọi môi trường.

## Kiểm thử mã nguồn

- Frontend: 154 kiểm thử đạt; TypeScript đạt.
- Backend: 1.199 kiểm thử đạt, 7 bỏ qua; có cảnh báo bảng lồng trong DOCX được làm phẳng.
- Rust: 7 kiểm thử đạt, 1 bỏ qua vì phụ thuộc kho khóa của phiên desktop.
- Kiểm thử cấu trúc bản dịch đã được cập nhật để kiểm tra cả nội dung code có và không có Markdown fence.
