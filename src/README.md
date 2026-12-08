# 소스 구성

`main.js`는 Electron 시작, 창 생성과 IPC 연결을 담당합니다. `ui/index.html`과 `ui/app.js`는 런처 화면의 진입점입니다.

## 기능별 모듈

| 폴더 | 담당 기능 |
| --- | --- |
| `app/` | 런처 preload, 사용할 기능 선택 |
| `auth/` | 계정 인증, 로그인 정보 암호화, macOS 키체인 복구 |
| `nas/` | NAS 연결, 파일 작업 확인, 업로드 계획, 전송 대기열, 무결성 검사 |
| `sync/` | 백업·동기화, 홈에 등록한 동기화 영역 |
| `media/` | 파일 미리보기·스트리밍, 음악 라이브러리·메타데이터 |
| `mail/` | IMAP·POP3·SMTP, 메일 IPC, 첨부 파일 |
| `ai/` | EXAONE 연결, 문서·코드 첨부 처리 |
| `github/` | GitHub 저장소 조회·접근 검사 |
| `server/` | 서버 배포, 상태 감시·일일 보고 |
| `terminal/` | 터미널 preload, 저장 명령어 백업·복원 |
| `updates/` | 앱 업데이트, 버전·서명 매니페스트 |
| `dialogs/` | 앱 자체 확인창 preload |
| `network/` | 공용 HTTPS 연결·인증서 검사 |
| `platform/` | Windows 작업 표시줄·바로가기 아이콘 |

## 화면 파일

| `ui/` 하위 폴더 | 내용 |
| --- | --- |
| `assets/` | 앱·트레이·Dock 아이콘, 밝은·어두운 로고 |
| `shared/` | 공용 아이콘, 테마, 하단 알림 |
| `styles/` | 공통 스타일·레이아웃·모션 |
| `workspace/` | 홈 동기화 영역·작업 공간 UI |
| `mail/` | 메일 UI |
| `media/` | 문서 미리보기 UI, 영상 자막 |
| `terminal/` | 터미널 페이지·UI |
| `dialogs/` | 앱 자체 확인창 페이지·UI |
| `preview/` | 브라우저 미리보기용 예제 연결 |

파일을 옮길 때는 `require`·`import`, HTML 리소스 경로, `main.js`의 preload·페이지·아이콘 경로도 함께 변경합니다. 앱의 UI 프로토콜 허용 목록은 `media/preview.js`, 설치 패키지의 리소스 경로는 `../scripts/package.mjs`에서 관리합니다. `ui/vendor/` URL은 패키지 의존성을 제공하는 가상 경로입니다.
