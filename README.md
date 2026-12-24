<img src="docs/sonac-studio-logo.png" alt="소낙 스튜디오 로고" width="96">

# 소낙 런처 · SONAC LAUNCHER

NAS 파일, 미디어, 메일, GitHub, 서버 배포를 한곳에서 다루는 **Windows·macOS·Linux 데스크톱 앱**입니다.

### [▶ 바로 체험하기](https://rednoti.github.io/Sonac_Launcher/sonac-launcher-design.html)

링크를 누르면 브라우저에서 바로 화면과 모션을 눌러볼 수 있습니다.

다크·라이트 모드와 데스크톱·iPhone·Galaxy 화면을 비교할 수 있습니다.

<br>

\*예제 데이터만 사용하고 실제 계정·서버에는 연결하지 않습니다.

<br>

[![소낙 런처 a0.5.9.2 UI와 애니메이션 미리보기](docs/previews/ui-motion.gif)](https://rednoti.github.io/Sonac_Launcher/sonac-launcher-design.html)

*a0.5.9.2의 홈·파일 스테이션·NAS 관리·서버·라이트 모드·메일을 담은 실제 UI 시연입니다. 모든 계정과 파일은 예제 데이터입니다.*

[설치 파일 받기](https://github.com/RedNoti/Sonac_Launcher/releases/latest) · [디자인 명세](docs/sonac-launcher-design.md) · [상세 사용법](GUIDE.md)

## 주의사항

### 베타 소프트웨어 사용 안내

본 소프트웨어는 베타 버전으로, 예기치 않은 오류나 서비스 중단이 발생할 수 있습니다.

NAS 연결 및 데이터 전송 과정의 보안과 안정성을 완전히 보장하지 않습니다. 사용 전 중요한 데이터를 별도로 백업하고, 연결 대상과 접근 권한을 확인해 주세요.

본 소프트웨어 사용으로 발생하는 데이터 손실, 보안 사고 및 그 밖의 손해에 대해 개발자는 관련 법령이 허용하는 범위 내에서 책임을 지지 않습니다.

<br>

## 주요 기능

| 기능 | 할 수 있는 일 |
| --- | --- |
| 파일 스테이션 | NAS 파일 업로드·다운로드·미리보기·이름 변경·압축 풀기 |
| 백업·동기화 | NAS 폴더를 PC로 받기, GitHub 최신 파일 적용, 파일 충돌 확인·등록 해제 |
| 미디어 | NAS 영상·음악 재생, 자막 선택, 파일 탐색기에서 큰 영상 재생 |
| 메일 | IMAP·POP3 계정 연결, 메일 읽기·작성·첨부. NAS 없이도 사용 가능 |
| GitHub·터미널 | 저장소·최신 커밋 확인, 로컬 터미널, 명령어 저장·백업 |
| 서버 업데이터 | GitHub 릴리스 ZIP 배포, 실행·로그·웹 상태 점검, Discord 알림 |
| AI 채팅 | 문서·코드 파일 첨부 질문, 지원 형식의 수정본 저장, 다른 화면에서도 응답 생성 유지 |
| NAS 관리 | 관리자 계정에서 리소스·로그·저장소 조회 |

## 설치

[최신 릴리스](https://github.com/RedNoti/Sonac_Launcher/releases/latest)에서 운영체제에 맞는 설치 파일을 받아 진행합니다. (맥은 애플 실리콘버전으로만 지원합니다)

- **Windows x64 (Intel·AMD)**: MSI를 실행합니다.
- **macOS (Apple Silicon)**: DMG를 열고 앱을 **응용 프로그램** 폴더로 옮깁니다.
- **Linux x64 (Intel·AMD, Ubuntu·Debian 계열)**: DEB를 설치합니다. 새 버전도 DEB를 내려받아 설치합니다.

<br>

macOS에서 신뢰할 수 있는 테스트용 빌드가 차단되면 최초 실행 시도 후

**시스템 설정 → 개인정보 보호 및 보안 → 그래도 열기**를 사용합니다.

<br>

## 시작하기

1. **NAS**, **서버 업데이터**, **메일** 중 사용할 기능을 고릅니다. 여러 기능을 함께 선택할 수 있습니다.
2. NAS를 쓴다면 DSM 주소를 등록하고 로그인합니다.

   서버 업데이터와 메일만 사용할 때는 NAS 로그인이 필요하지 않습니다.

3. 홈에서 원하는 기능을 엽니다. 동기화 폴더는 **설정 → 백업 · 동기화**에서 관리합니다.

<br>

## 안내사항

- NAS 동기화는 **NAS → PC 단방향**입니다.

  내용이 같으면 건너뛰고, NAS 파일이 더 최신이면 교체합니다.

  더 최신이 아니거나 수정 시각을 비교할 수 없으면 수동 동기화에서 유지·교체를 선택합니다.

  선택은 설정에서 기억하거나 다시 확인하도록 바꿀 수 있습니다.

<br>

- GitHub **최신 파일 적용**도 기존 PC 파일과 충돌하면 동기화 충돌 설정에 따라 처리합니다.

  원격에서 삭제된 파일이나 PC에만 있는 파일은 지우지 않습니다.

- **동기화 해제·영역 삭제는 등록 설정만 삭제**합니다. 실제 PC·NAS·GitHub 폴더와 파일은 유지합니다.
- 저장한 비밀번호와 토큰은 운영체제의 암호화 기능으로 보호합니다.
- 모바일 화면은 차후 진행될 모바일 앱 내 예상 UI를 띄우고 있습니다. 차후 실제 앱 개발이 진행되며 변경 될 수 있으며

  Android·iOS 설치 앱은 현재 제공하지 않습니다.

<br>

## 개발 및 프로젝트 구조

앱의 실행부는 **Rust/Tauri**, 화면은 **HTML/CSS/JavaScript**입니다.

| 경로 | 용도 |
| --- | --- |
| `src-tauri/` | 현재 앱의 Rust 실행부·네이티브 설정·브리지 |
| `src/ui/` | 실제로 사용하는 화면·스타일·입력 처리 |
| `scripts/` | UI 준비·설치 패키징·릴리스 검증·서명 도구 |
| `test/` | 현재 화면·브리지·릴리스 호환성 테스트 |
| `legacy/electron/` | 이전 Electron 소스·전용 테스트·일회성 계정 이전 도구 |
| `.tauri-ui/` | 생성된 UI 파일. 소스가 아니며 Git에서 제외 |

```sh
npm ci
npm start
npm run check
npm test
npm run test:rust
```

Node는 UI 준비와 빌드·검증 도구에 사용하며, 설치 앱에는 Node 실행부나 사이드카를 넣지 않습니다. `npm run build`는 현재 OS의 설치 파일을 만듭니다. 정식 배포는 [릴리스 워크플로](.github/workflows/release.yml)와 [네이티브 빌드 안내](src-tauri/README.md)를 따릅니다. 기존 저장 계정 이전은 [보관 도구 안내](legacy/electron/README.md)를 참고하세요.
