# Sonac Launcher 릴리스 빌드

- 사용자 결정: 앞으로 앱의 기능 추가·수정과 실행부는 Rust/Tauri 기반으로 개발한다. 기존 HTML/CSS/JavaScript는 UI 렌더링 용도로 유지하며, Electron/Node 실행부나 Node 사이드카로 기능을 새로 구현하지 않는다. 기존 Electron 소스는 미이전 기능의 동작과 계정 이전을 참고하는 동안 보존한다. API 이름 연결만으로 이전 완료로 표시하지 않는다.

- 사용자 선호(2026-12-10): 앞으로 "빌드" 요청은 기본적으로 GitHub Actions 검사·빌드와 GitHub 릴리스 업로드까지 진행한다. 로컬 빌드만 요청하면 그 범위를 따른다. 런처는 `.github/workflows/release.yml`과 `a` 버전 태그를 사용하고, Actions 완료와 실제 릴리스 첨부 파일을 확인한 뒤 보고한다.
- 기존 업데이트 개인키는 사용자가 승인한 GitHub Actions 시크릿 `SONAC_UPDATE_KEY`로만 전달하고, 소스·로그·릴리스 파일에 포함하지 않는다. 공개키 `.github/update-public-key.pem`과 일치하는지 검사한다. Firebase 클라이언트 설정은 `SONAC_FIREBASE_CONFIG` 시크릿을 사용한다. 새 키를 생성해 기존 업데이트 키를 교체하지 않는다.
- 매 빌드 결과를 보고할 때 설치 파일과 함께 **패치 내역**을 표시한다. 직전 릴리스 이후의 커밋과 이번 작업의 변경 사항을 확인하고, 실제 빌드에 포함된 기능 변경과 버그 수정을 사용자 관점에서 짧게 요약한다. 버전만 변경한 빌드라면 그 사실을 적는다.

- 표시 버전은 `package.json`의 `releaseVersion`으로 관리한다. Windows MSI의 `version`은 이전 배포보다 높은 세 부분 숫자로 지정하고 `package-lock.json`의 루트 버전 두 곳과 맞춘다. a0.3.7의 MSI 버전은 0.3.21이다.
- Windows와 Mac의 내부 빌드 번호는 같은 `package.json`의 `version`을 사용한다. 빌드 후 MSI의 `ProductVersion`과 Mac 앱의 `CFBundleVersion`·`CFBundleShortVersionString`이 같은지 실제 설치 패키지에서 확인한다.
- 빌드 전에 기존 배포에 사용한 업데이트 서명 키를 확인한다. 키가 없으면 기존 키를 복구한 뒤 빌드한다. 빌드 스크립트가 새로 만든 키로는 기존 설치본이 업데이트를 검증할 수 없다.
- Windows 업데이트 변경 시 숨김 PowerShell이 별도 설치 도우미를 시작하는지, 런처가 `helper-ready`를 기다린 뒤 종료하는지, 도우미가 MSI 설치 후 `resources\sonac-release.txt`를 확인하고 재실행하는지 점검한다.
- 릴리스마다 `npm run check`와 `node --test test/update-manifest.test.js`를 실행한다. Apple Silicon DMG와 Windows x64 MSI를 만들고, 두 매니페스트의 채널·버전·서명·설치 파일 해시를 확인한다. 알파는 `SONAC_RELEASE_CHANNEL=a npm run build`로 빌드한다.
- Mac에서 MSI를 만드는 과정과 Windows에서 설치 및 자동 재실행을 확인하는 과정을 구분해서 보고한다. 이전 버전의 업데이트 도우미가 실패하면 a0.3.7 MSI를 수동 설치한 뒤, 같은 키로 서명한 상위 버전으로 업데이트를 검증한다. 실패 로그는 `%APPDATA%\sonac launcher\update-logs`에서 확인한다.

- 사용자 선호(2026-12-15): Mac Actions가 지연되면 러너 배정 전 대기와 실제 빌드 지연을 구분하고 배포를 끝까지 확인한다. Apple Silicon을 유지한다. 재시도 절차와 확인된 원인은 [macOS 러너 대응 기록](docs/releases/macos-runner-troubleshooting.md)을 따른다. queued + runner_name=null + 실행 단계 없음이면 호스트 배정 대기로 판단하고, 수 분 지속 시 종료 확인 후 동일 태그로 재시도한다. 재실행이 계속 대기하면 main 워크플로에서 source_ref=원래 태그로 새 실행하는 우회책을 사용한다. main 전환이 장애를 해결한다고 단정하지 않는다. 이미 빌드 단계가 실행 중이면 해당 단계 로그를 확인한다.

- 사용자 선호(2026-12-16): 앞으로 모든 빌드는 Windows x64 MSI, Mac Apple Silicon DMG, Linux x64(ARM 제외) 설치 파일을 함께 GitHub 릴리스에 업로드한다. Linux 기본 형식은 Ubuntu·Debian용 .deb이며, Linux Actions에서 Electron ABI에 맞춘 node-pty 빌드와 패키지·네이티브 터미널 실행 검증을 수행한다. Linux는 현재 설치 파일을 내려받아 설치하며 자동 설치 업데이트 지원 여부를 구분해 보고한다.
