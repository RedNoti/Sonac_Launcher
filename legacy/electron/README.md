# 보관된 Electron 실행부

이 폴더는 이전 버전의 동작 비교, 기존 암호화 계정 이전, 구형 설치본의 업데이트 호환 검증을 위해 보존합니다. 현재 앱의 실행·빌드 경로는 `../../src-tauri/`입니다. 과거 코드가 남아 있다고 해당 기능이 현재 Electron으로 실행되는 것은 아닙니다.

- `src/`: 이전 Electron/Node 실행부. UI는 현재 `../../src/ui/`를 참조합니다.
- `scripts/migrate-accounts.cjs`: OS safeStorage를 사용하는 일회성 계정 이전. 일반 앱의 사이드카가 아닙니다.
- `test/`: 이전 실행부 회귀 테스트. 현재 UI·Rust 검증과 별도 실행합니다.
- `scripts/`, `workflows/`: 과거 Electron/격리 preview 설치·검증 방식의 참고 자료. 자동 실행되지 않습니다.
- `package.json`, `package-lock.json`: 이 보관 코드에만 필요한 의존성

```sh
# 과거 코드의 비교·검증이 필요할 때만 설치합니다.
npm ci --prefix legacy/electron
npm run check --prefix legacy/electron
npm run test:legacy

# 기존 OS 암호화 계정 이전
npm run migrate:accounts
```

`npm run start --prefix legacy/electron`은 과거 실행부를 명시적으로 여는 참고 경로입니다. 현재 화면과 과거 실행부의 동등성이나 옛 패키징 스크립트의 신규 릴리스 지원을 보장하지 않습니다. 일반 사용자 데이터로 비교하지 말고 분리한 환경을 사용하세요.

업데이트 매니페스트와 NAS 서명 형식의 공용 순수 함수는 `../../scripts/lib/`에 있습니다. 현재 `test/update-manifest.test.js`는 구형 설치본이 새 릴리스를 받아들이는지 확인하기 위해 이 폴더의 updater 일부도 의도적으로 참조합니다.
