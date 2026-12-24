# 파일 스테이션 Electron / Tauri 비교

Mac의 동일한 환경에서 소낙 런처의 파일 스테이션 화면을 비교하는 로컬 실험입니다. 화면과 CSS는 두 실행에서 같은 파일을 사용합니다. 비교용 IPC는 목록 1,500개를 반환하고, 각각 Node.js와 Rust에서 64MiB를 임시 파일로 순차 기록합니다. 조작 시간과 겹치도록 256KiB마다 10ms씩 대기합니다.

저장소 루트에서 Node 의존성과 Rust 도구가 준비된 상태로 실행합니다.

```sh
node scripts/tauri-preview.mjs --benchmark
cargo build --locked --release --manifest-path tauri-preview/Cargo.toml
node scripts/tauri-benchmark/run.mjs tauri-preview/target/release/sonac-tauri-preview 3
```

(Windows에서 시험할 경우 실행 파일 이름에 `.exe`를 붙입니다.) 비교 중에는 창을 가리거나 다른 작업으로 시스템 부하를 늘리지 않습니다. 실행 순서는 회차마다 교차합니다. 프로세스 시작부터 홈 표시까지, 목록 1,500개 표시까지, 평상시와 쓰기 중 스크롤의 프레임 간격 p95와 50ms 초과 횟수를 기록합니다. 50ms는 프레임 간격이며 클릭 지연 시간이 아닙니다.

이 실험은 실제 NAS의 TLS·인증·응답 속도, 영상 재생, 전체 프로세스의 메모리 사용량을 측정하지 않습니다. 화면 갱신 주기와 목록 렌더링 결과는 OS와 WebView 버전에 따라 달라질 수 있습니다.

일반 미리보기를 다시 빌드하려면 `node scripts/tauri-preview.mjs`를 옵션 없이 실행한 뒤 Cargo 빌드를 다시 실행합니다.
