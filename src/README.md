# 현재 화면 소스

`src/ui/`는 Rust/Tauri 앱이 실제로 사용하는 HTML·CSS·JavaScript 화면입니다. JavaScript가 남아 있는 이유는 UI 렌더링·입력·애니메이션과 Rust IPC 연결을 담당하기 때문입니다. NAS·메일·계정·파일·업데이트 실행부는 `../src-tauri/src/`에 있습니다.

- `ui/app.js`, `ui/index.html`: 런처 화면 진입점
- `ui/shared/`, `ui/styles/`: 공용 아이콘·테마·반응형 배치
- `ui/nas/`, `ui/workspace/`, `ui/mail/`, `ui/server/`: 기능별 화면
- `ui/media/`, `ui/terminal/`, `ui/dialogs/`: 미디어·터미널·확인창
- `ui/preview/`: 실제 계정을 쓰지 않는 브라우저 시연

`node ../scripts/prepare-ui.mjs`가 화면·브리지를 `../.tauri-ui/`에 준비합니다. 이 생성 폴더는 수정하지 않습니다.

기존 Electron/Node 실행부와 그 전용 테스트·설치 스크립트는 `../legacy/electron/`에 보관하며, 일반 실행·패키징 경로에서 사용하지 않습니다.
