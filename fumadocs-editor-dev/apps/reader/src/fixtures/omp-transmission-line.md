**Đường truyền phối hợp** (*matched transmission line*) là đường truyền có tải cuối thỏa:

\[
Z_L=Z_0
\]

trong đó \(Z_L\) là trở kháng tải, \(Z_0\) là trở kháng đặc trưng của đường truyền.

Hệ quả:

- Hệ số phản xạ tại tải:
  \[
  \Gamma_L=\frac{Z_L-Z_0}{Z_L+Z_0}=0
  \]
- Không có sóng phản xạ từ tải về nguồn.
- Điện áp và dòng chỉ còn sóng tới; tỉ số \(V/I\) dọc đường truyền luôn bằng \(Z_0\).
- Không hình thành sóng đứng; công suất tới được tải hấp thụ hết, nếu tải thụ động.

Ví dụ: cáp đồng trục \(Z_0=50\,\Omega\) nối với tải \(50\,\Omega\).

---

**Đường truyền không phối hợp** (*mismatched transmission line*) là khi:

\[
Z_L\ne Z_0
\]

Hệ quả:

- Một phần sóng tới bị phản xạ tại tải:
  \[
  \Gamma_L=\frac{Z_L-Z_0}{Z_L+Z_0}\ne 0
  \]
- Trên đường truyền tồn tại cả sóng tới và sóng phản xạ.
- Điện áp và dòng biến thiên theo vị trí, tạo **sóng đứng**. Các điểm cực đại/cực tiểu điện áp và dòng xen kẽ nhau.
- Trở kháng nhìn vào đường truyền phụ thuộc chiều dài đường truyền và vị trí đo.
- Không phải toàn bộ công suất tới được truyền vào tải; phần không hấp thụ sẽ phản xạ về phía nguồn.

Các trường hợp đặc biệt:

\[
Z_L=0 \quad \text{(ngắn mạch)} \Rightarrow \Gamma_L=-1
\]

\[
Z_L\to\infty \quad \text{(hở mạch)} \Rightarrow \Gamma_L=+1
\]

Cả hai đều phản xạ toàn phần; khác nhau ở pha của điện áp phản xạ.