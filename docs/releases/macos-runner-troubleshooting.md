# macOS Actions 러너 배정 지연 대응

2026-12-15 a0.5.7.1 배포에서 확인한 내용입니다.

## 관측과 원인

Mac 작업이 queued 상태에서 runner_name이 null이고 실행된 단계가 없었습니다. Windows 검사와 기존 소스 검사는 통과했습니다. 중복 실행이 모두 종료된 상태에서도 같은 증상이 이어졌습니다. 따라서 이 대기는 의존성 설치, 코드 테스트, DMG 생성 또는 서명 단계의 실행 시간에 포함되지 않습니다.

GitHub의 macOS ARM 호스트가 배정돼도 온라인으로 올라오지 못해 작업이 다시 대기하는 간헐 문제가 보고되어 있습니다. 이번 증상과 일치하지만 GitHub 내부 장애 원인을 이 저장소에서 직접 확인한 것은 아닙니다.

- https://github.com/actions/runner-images/issues/15291
- https://docs.github.com/en/actions/reference/runners/github-hosted-runners

a0.5.7.1에서는 태그 실행과 작업 재실행이 대기했으며, 최종적으로 main 워크플로를 실행하면서 source_ref=a0.5.7.1을 지정한 실행이 러너를 얻었습니다. main 전환이 호스트 장애를 해결한다는 인과관계는 확인되지 않았습니다.

성공 실행은 https://github.com/RedNoti/Sonac_Launcher/actions/runs/49416049128 입니다.
Windows 검사는 2026-12-15 08:08:19 KST에 끝났고 Mac의 Set up job은 08:08:24 KST에 시작했습니다. 러너가 확보된 후 npm ci는 11초, 전체 테스트는 16초, MSI 도구 설치는 17초가 걸렸습니다.

## 다음 배포에서의 대응

1. 작업 API의 status, runner_name, steps를 먼저 확인합니다. queued이며 runner_name이 없고 실행 단계가 없으면 배정 대기입니다. 이미 실행 중인 단계가 있으면 해당 로그를 분석하며 정상 빌드를 취소하지 않습니다.
2. 수 분 이상 배정되지 않으면 같은 소스로 재시도합니다. 취소를 요청한 뒤 실제 종료를 확인하고 한 실행만 남깁니다. 짧은 간격으로 반복 취소하지 않습니다.
3. 취소된 build 작업만 gh run rerun RUN_ID --job JOB_DATABASE_ID로 재요청할 수 있습니다. 이 값은 steps의 번호가 아니라 작업 API의 databaseId입니다.
4. 재실행도 오래 대기하면 gh workflow run release.yml --ref main -f source_ref=a버전으로 새 실행을 시작합니다. source_ref는 반드시 이미 존재하는 원래 릴리스 태그를 사용합니다. 현재 워크플로는 체크아웃 HEAD와 릴리스 태그의 커밋 일치를 검증합니다.
5. Apple Silicon을 유지합니다. 현재 검증한 라벨은 macos-15이며 성공 로그의 Image가 macos-15-arm64인지 확인합니다. Intel로 변경하거나 새 서명 키를 생성하지 않습니다.
6. 최종 Actions 성공, 실제 릴리스 첨부 파일, 두 매니페스트의 서명·채널·해시, MSI와 Mac 앱 내부 버전을 확인한 뒤 완료로 보고합니다.

## 해결 범위

재실행은 호스팅 오류의 우회책입니다. timeout-minutes를 늘려도 배정되지 않는 VM 자체를 고칠 수 없습니다. 다른 ARM macOS 이미지의 사용은 의존성 및 설치 패키지를 다시 검증해야 합니다. 지속적으로 전용 자원을 확보하려면 자체 Apple Silicon 러너나 별도 러너 서비스도 검토할 수 있지만, 장비·계정·비용과 관리 권한이 필요하므로 임의로 도입하지 않습니다.

## 2026-12-22 · a0.6.0 Rust 시험판

[태그 실행 51008701264](https://github.com/RedNoti/Sonac_Launcher/actions/runs/51008701264)의 Windows MSI와 Linux DEB는 빌드·패키지 내부 버전·아키텍처·기존 키 서명 검증에 성공했습니다. Mac은 runner_name이 없고 실행 단계가 없는 배정 대기였습니다. 다른 플랫폼 종료 후 취소 완료를 확인하고 Mac 작업만 재요청했지만, 재실행도 실행 단계 없이 종료됐습니다.

이번에는 GitHub 주석이 hosted runner 확보 실패 및 macOS arm64 러너 용량 부족을 명시했습니다. 앱 컴파일 또는 Xcode 작업에서 발생한 오류가 아닙니다.

기본 브랜치 직접 푸시는 자동 승인 검토에서 차단됐으므로 기본 브랜치를 변경하지 않았습니다. 시험판 브랜치의 워크플로가 `source_ref=a0.6.0-rust-preview`를 받아 원래 태그의 소스만 체크아웃하도록 수정하고, `release.yml --ref codex/rust-preview-a0.6.0 -f source_ref=a0.6.0-rust-preview`로 [새 실행 51043027531](https://github.com/RedNoti/Sonac_Launcher/actions/runs/51043027531)을 시작했습니다. 새 실행은 Apple Silicon 러너를 배정받아 실제 컴파일 단계로 진행했습니다. 브랜치 전환 자체가 호스트 용량 문제를 해결했다고 단정하지 않습니다.

시험판은 `a0.6.0-rust-preview` 태그와 `preview-*.json`을 사용합니다. 기존 자동 업데이트 파서는 해당 태그를 버전으로 인식하지 않으며, 시험판을 기존 Electron 사용자에게 자동 적용하지 않습니다. 원래 태그는 이동하지 않았습니다.

새 실행 51043027531은 Windows·Mac·Linux 빌드와 게시 작업까지 모두 성공했습니다. [공개 시험판](https://github.com/RedNoti/Sonac_Launcher/releases/tag/a0.6.0-rust-preview)에 설치 파일 3개와 서명 매니페스트 3개가 첨부됐습니다. 세 실제 첨부 파일을 다시 내려받아 기존 공개키 서명·크기·SHA-256을 확인했으며, 정규 latest 릴리스는 a0.5.9.6으로 유지됐습니다. MSI ProductVersion과 Mac CFBundleVersion·CFBundleShortVersionString은 패키지 검사에서 모두 0.6.0으로 확인됐습니다. Windows 실제 설치·실사용 검증과 전체 기능 전환 검증은 별도입니다.
