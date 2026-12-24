# 소낙 런처 Rust/Tauri 실행부

현재 데스크톱 앱의 실행부입니다. `src/`에 NAS·계정·메일·미디어·동기화·서버·터미널·업데이트 처리가 있고, 화면은 `../src/ui/`를 사용합니다. `npm start`와 정식 릴리스 모두 이 실행부를 사용하며 Node 사이드카는 포함하지 않습니다.

```sh
npm ci
npm start
npm run check
npm test
npm run test:rust
```

`npm run build`는 실행한 운영체제용 설치 파일을 만들고, `.github/workflows/release.yml` → `native-release.yml`은 세 플랫폼의 검증·서명·게시를 담당합니다. 로컬 Mac 산출물 수신과 검증된 Windows/Linux 아티팩트 재사용 경로도 유지합니다. 실제 사용자 계정·기기에서의 확인과 모의 서버 테스트는 구분해서 보고합니다.

## 구성

- `tauri.conf.json`: 공용 UI·창·권한 설정. 개발 실행은 기존 데이터 위치와 격리를 유지합니다.
- `tauri.release.conf.json`: 기존 설치본을 이어받는 배포 식별자·Windows 업그레이드 정책
- `tauri.release.build.json`: `scripts/stage-release.mjs`가 만드는 플랫폼별 생성 설정
- `nas-bridge.js`, `terminal-bridge.js`, `prompt-bridge.js`: 화면과 Rust 명령 연결
- `migration.json`: 기능·플랫폼 검증 체크리스트. API 연결만으로 완료 처리하지 않습니다.
- `windows/`: 기존 MSI 설치 경로·자동 업데이트 호환 템플릿

프로젝트 폴더와 Cargo 패키지 이름에서 `preview` 명칭은 제거했습니다. 다만 개발 설정의 `kr.sonac.launcher.preview`와 기존 보안 저장소의 `*.preview.*` 식별자는 저장 계정·설정 접근 및 운영 설치본과의 격리 호환성 때문에 유지합니다. 정식 설치본의 식별자는 계속 `kr.sonac.launcher`입니다. 폴더 정리를 이유로 계정 저장 위치나 서명 키를 교체하지 않습니다.

## 기존 계정 이전

기존 Electron 암호문을 OS의 `safeStorage`로 읽는 경우에만 보관된 도구가 필요합니다.

```sh
npm ci --prefix legacy/electron
npm run migrate:accounts
```

계정 정보는 전용 stdin 파이프로 Rust에 전달하며 설정 파일·인수·로그에 기록하지 않습니다. `SONAC_RUST_EXECUTABLE`로 설치 앱 실행 파일을 지정할 수 있습니다. 일반 실행에는 Electron 설치가 필요하지 않습니다. 과거 소스와 테스트는 [보관 안내](../legacy/electron/README.md)를 참고하세요.
