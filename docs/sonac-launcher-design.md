# SONAC LAUNCHER 디자인·모션 가이드

기준 버전 a0.5.9.6 · 내부 버전 0.5.21 · 정리일 2026-12-16

[움직이는 HTML 가이드](sonac-launcher-design.html)

## 1. 문서와 미리보기

현재 저장소의 UI 구현을 기준으로 화면 구성, 컴포넌트, 상태, 애니메이션을 정리했습니다. HTML은 실제 앱의 CSS·아이콘·렌더링 코드를 포함하는 독립 파일입니다. 내려받아 브라우저에서 열면 인터넷 연결이나 추가 파일 없이 작동합니다.

HTML에는 공통 컴포넌트·아이콘을 포함한 20개 예제가 있습니다. 상단에서 화면을 선택하고, 실제 화면 안의 버튼·메뉴·탭을 누를 수 있습니다. 테마, 플랫폼 표시, 화면 폭, 모션 줄이기, 다시 재생도 제공합니다.

로그인·NAS 조회·동기화·AI 응답·메일·서버 점검은 예제 데이터입니다. 네트워크 요청, 계정 인증, 실제 파일 수정과 시스템 명령 실행은 하지 않습니다. 음악은 진행 상태를 확인할 수 있는 30초 무음 WAV를 사용하고, 영상은 시각적 배치를 보여줍니다. 실제 NAS 영상·음원은 포함하지 않습니다. 터미널은 별도 예제 화면이며 실제 셸을 실행하지 않습니다.

## 2. 전체 방향

어두운 중성 배경, 단계가 나뉜 면, 선형 아이콘, 둥근 컨트롤을 사용합니다. 주요 동작은 파랑, 정상은 초록, 주의는 노랑, 실패는 붉은 계열로 구분합니다. 색만으로 상태를 전달하지 않고 문구·수치·아이콘을 함께 사용합니다.

글꼴은 Apple SD Gothic Neo, Malgun Gothic, Noto Sans KR, system-ui, sans-serif 순입니다. 시스템 글꼴 차이 때문에 Windows와 Mac의 글자 모양은 달라질 수 있습니다. 화면 전체를 확대하는 방식 대신 콘텐츠 폭과 타일 배치를 조절합니다.

| 규격 | 현재 값 |
| --- | --- |
| 컨트롤 높이 | 39 / 47 / 56px |
| 컨트롤 모서리 | 12 / 14 / 18px |
| 공통 뒤로가기 | 44×44px, 반경 15px, 꺾쇠 아이콘 |
| 아이콘 | SVG, currentColor 기반, 장식용은 aria-hidden |
| 포커스 | 3px 테두리, 기본 offset 2px |
| 일반 본문 | 14px 중심, 화면별 제목·메타데이터 크기 별도 지정 |
| 수치 | tabular-nums를 사용해 사용량·시간의 자리 폭 유지 |

## 3. 색상과 테마

색은 CSS 변수로 관리합니다. 앱 전체, 확인창, 터미널에 같은 테마를 전달합니다. 컬러 앱 타일의 아이콘은 두 테마 모두 밝게 유지합니다.

<!-- TOKENS -->
| 변수 | 다크 | 라이트 |
| --- | --- | --- |
| --bg | `#0f1013` | `#dde1e8` |
| --panel | `#15171c` | `#e4e8ee` |
| --card | `#14171d` | `#e6e9ef` |
| --tonal | `#1e2430` | `#ced6e2` |
| --overlay | `#20242d` | `#eaedf2` |
| --line | `#23262d` | `#c5cdda` |
| --border | `#3a3f4b` | `#a7b3c6` |
| --text | `#ecedef` | `#202b3d` |
| --muted | `#9ba1ad` | `#455266` |
| --blue | `#2f66d8` | `#2f66d8` |
| --focus | `#8ab4ff` | `#2a59ae` |
| --good | `#4cc38a` | `#0e5737` |
| --warning | `#e8b24a` | `#654607` |
| --error | `#ffb2ab` | `#8f2637` |

테마 토글은 해·달 손잡이 이동, 파동, 광선 회전·별 반짝임을 포함합니다. 동작 줄이기에서는 위치와 상태를 즉시 반영합니다. 텍스트·표·강조색은 라이트 테마에서 각각 별도로 바뀌므로 전체 화면 반전 효과로 구현하지 않습니다.

라이트 테마는 순백에 가까운 면을 쓰지 않습니다. 배경 `#dde1e8` 위에 패널·카드·오버레이를 한 단계씩 밝게 올리고, 어두워진 배경에 맞춰 글자와 상태색의 명도를 함께 낮췄습니다.

## 4. 시작 화면과 로그인

사용 기능 선택은 NAS·서버·메일 조합으로 구성합니다. 단계별 진행 표시, 선택 타일 강조, 단계 진입 모션이 있습니다. 선택한 기능에 따라 로그인 경로와 홈 진입 화면이 바뀝니다.

NAS 로그인에는 저장된 NAS 선택, 주소·계정·비밀번호, OTP, 로그인 유지와 상태 표시가 있습니다. AI·서버 업데이터 로그인은 별도 계정 화면을 사용합니다. 실제 앱에서는 권한 확인이 끝난 연결 상태로 홈을 그려 NAS 관리 메뉴가 나중에 끼어드는 현상을 줄입니다.

로딩 상태는 공통 회전 표시와 접근성 상태 설명을 사용합니다. 실패하면 오류 문구를 다시 읽을 수 있어야 합니다.

## 5. 홈과 창 크기 대응

로고와 동기화·편집·설정 버튼을 상단에 둡니다. 그 아래에 SYNOLOGY, 미디어, GIT, 서비스 그룹과 권한이 있는 경우 NAS 관리 그룹을 표시합니다. 하단은 동기화 폴더입니다.

| 영역 | 현재 구현 |
| --- | --- |
| 콘텐츠 최대 폭 | 1600px |
| 로고 위 여백 | 기본 clamp(40px, 5dvh, 64px), 짧은 창에서는 40px |
| 좌우 여백 | 기본 clamp(24px, 5vw, 120px) |
| Mac 타일 크기 | 최소 104px, 선호 크기 최대 144px |
| Windows 타일 크기 | 최소 112px, 선호 크기 최대 152px |
| 타일 글자 | Mac 14px, Windows 15px |
| 배치 계산 | 창 크기 또는 메뉴·폴더 구조가 바뀔 때 requestAnimationFrame으로 계산 |
| 작은 창 | 폭 900px 이하에서 CSS 줄바꿈·작은 타일 규칙 사용 |

남는 가로·세로 공간을 측정해 선호 크기 안에서 타일을 키웁니다. 최소 크기로도 모두 담을 수 없으면 스크롤을 허용합니다. 폴더를 많이 추가했을 때 모든 항목이 반드시 한 화면에 들어간다는 규칙은 없습니다.

타일 진입은 600ms입니다. 100ms부터 항목마다 55ms씩 순서를 주며 페이지 전환 시 추가 지연이 적용될 수 있습니다. 호버는 위로 6px 이동하고 1.04배가 되며, 누르면 0.96배로 줄어듭니다.

## 6. 파일 스테이션

좌측 경로·공유 폴더, 상단 경로와 탐색 컨트롤, 중앙 파일 목록·그리드, 선택 작업 표시줄로 구성합니다. 폴더와 파일은 각각의 아이콘과 선택 상태로 구분합니다.

다중 선택·선택 개수 변화·아이콘 교체·우클릭 메뉴에 모션을 적용합니다. 우클릭 메뉴는 창 바깥으로 나가지 않도록 위·아래와 좌·우 방향을 조절합니다. 키보드 방향키, Home·End, Enter, Escape로 메뉴를 조작합니다.

미리보기에는 이미지·PDF·문서·텍스트·미디어별 제한이 있습니다. a0.5.8 기준 큰 영상은 우클릭의 플레이어로 재생을 사용할 수 있습니다. 독립 재생은 기존 미디어 연결 폴더를 변경하지 않으며 뒤로 가면 탐색기로 돌아갑니다.

## 7. 동기화와 파일 충돌

동기화 폴더는 단일 폴더 또는 그룹 타일로 표시합니다. 그룹 안에는 최대 네 칸의 미리보기와 추가 항목 수가 나타납니다.

하단 알림에는 현재 폴더, 전체 순서, 처리 건수 또는 전송량을 보여줍니다. 알림을 펼치면 폴더별 결과가 나옵니다. 일부만 실패해도 실패로 표시하며 닫을 때까지 원인 확인이 가능합니다.

| 상황 | 동작 |
| --- | --- |
| 같은 내용 | 건너뜀 |
| NAS 파일의 수정 시각이 확실히 더 최신 | 다운로드·내용 검사 후 교체 |
| 서버가 더 최신이 아님 | 수동 동기화에서 PC 파일 유지 / 서버 파일로 교체 선택 |
| 시각 비교 불가 | 같은 확인창 제공. GitHub도 이 경우에 포함 |
| 앞으로 이 선택으로 고정하기 | 다음 충돌부터 기억한 유지·교체 적용 |
| 자동 동기화, 기억한 선택 없음 | 확인이 필요한 PC 파일 보존 |
| 확인 중 PC 내용 변경 | 교체하지 않고 오류로 안내 |

폴더 상세의 동기화 해제, 설정 → 백업 · 동기화의 기본 동기화 해제, 영역 설정의 영역 삭제를 제공합니다. 영역 안의 항목을 함께 해제할 수 있으며 PC·NAS·GitHub 파일은 유지합니다. 실행 중인 동기화가 있으면 완료 후 해제합니다.

설정의 동기화 충돌 확인 스위치를 다시 켤 수 있습니다. 끈 경우 PC 파일 유지 또는 서버 파일로 교체를 선택합니다. 일반 파일 작업 확인 생략과 독립적으로 작동합니다. 날짜는 최신 여부의 단서이며 내용은 해시로 별도 비교합니다.

## 8. NAS 시스템 창

리소스 모니터·로그 센터·저장소 관리자를 하나의 창에서 탭으로 전환합니다. 최대 1200px 폭, 최대 820px 높이이며 본문만 스크롤합니다. 작은 창에서는 여백을 줄이고 카드를 한 열로 배치합니다.

| 화면 | 구성 |
| --- | --- |
| 리소스 | CPU·메모리 원형 수치와 여유, 전체 네트워크, 인터페이스 표 |
| 로그 | 불러온 로그 건수, link down·up 건수, 날짜별 표, 100개 단위 페이지 |
| 저장소 | 볼륨별 사용량·남은 용량, 저장소 풀 표, 디스크 표 |
| 조회 불가 | 정상이나 0으로 만들지 않고 — 또는 확인 불가 |
| 갱신 실패 | 이전 값은 유지하며 갱신 실패임을 표시 |

리소스는 창이 열린 동안 5초마다 조회합니다. 보이지 않는 탭에는 inert를 적용하며 좌우 방향키와 Home·End로 이동합니다. 탭 슬라이드는 360ms, cubic-bezier(.22,.61,.36,1)입니다. 화면별 스크롤 위치를 유지합니다.

## 9. 영상 플레이어

상단 뒤로가기·제목, 영상 영역, 재생·탐색·음량·전체 화면, 자막, 영상 목록으로 구성합니다. 로딩 오버레이는 영상 위에 표시합니다.

NAS 영상은 플레이어 경로에서 미리보기 용량 제한을 적용하지 않습니다. 알려진 크기의 파일은 받아 온 구간부터 읽고 탐색할 수 있습니다. 실제 재생 가능 여부는 코덱·파일·NAS 응답에 따라 달라집니다. MKV 호환 처리, NAS·로컬 자막 선택과 상태 표시가 있습니다.

HTML 가이드의 영상 화면은 재생 컨트롤 배치와 로딩 상태를 보여주는 예제이며 실제 영상 스트림을 포함하지 않습니다.

## 10. 음악 플레이어

음악은 전체 페이지와 하단 현재 재생 알림으로 구성합니다. 폴더·트랙 목록, 제목·아티스트·길이·앨범 이미지, 재생·이전·다음·셔플·반복·좋아요, 진행 위치·음량을 제공합니다.

반복은 끔 → 전체 반복 → 한 곡 반복 순입니다. 다른 화면에서도 음악 알림을 펼쳐 조작합니다. 재생 중 이퀄라이저와 앨범 이미지에 상태 모션을 사용합니다. 재생 시간 갱신에서는 전체 트랙 목록을 반복 검색하지 않습니다.

음악 메타데이터는 보이는 항목을 중심으로 읽습니다. 앨범 이미지 URL 캐시는 제한하며 불필요한 URL과 이전 목록 참조를 해제합니다.

## 11. AI 채팅

좌측 새 대화·검색·대화 목록, 중앙 메시지, 하단 첨부·입력·추론 강도·전송으로 구성합니다. 사용자 메시지는 말풍선, AI 메시지는 아이콘과 본문으로 구분합니다.

대기 점 애니메이션, 단계 표시, 경과 시간, 스트리밍, 중지, 생성 파일·오류 상태를 제공합니다. 답변 중 다른 화면으로 이동해도 작업을 유지하고 하단 알림으로 진행·완료·실패를 보여줍니다. 대화 보기를 누르면 해당 대화로 돌아갑니다.

화면에 보이는 답변 갱신은 requestAnimationFrame으로 묶습니다. 추론 단계·경과 시간과 모델 응답 속도는 실제 요청에 따라 달라지며, 모션으로 응답 완료를 가장하지 않습니다.

## 12. 메일

메일 마크와 공통 뒤로가기, 검색·계정, 편지함 사이드바, 목록·읽기 영역으로 구성합니다. 읽지 않은 상태, 별표, 다중 선택, 폴더 이동·보관·스팸·휴지통을 구분합니다.

본문 읽기와 새 메일 작성은 각각 별도 화면 상태를 가집니다. 작성창은 열림 모션과 창 크기 전환을 사용합니다. 동기화에는 회전 아이콘과 진행선, 삭제에는 행 축소·이동 모션이 있습니다.

첨부 준비·연결 검사·메일 조회는 로딩 상태를 제공하며, 실패는 본문과 구별되는 안내로 표시합니다. 비밀번호와 실제 메일 내용은 HTML 가이드에 포함하지 않습니다.

## 13. GitHub와 터미널

GitHub 화면은 계정 연결 상태, 추적 저장소, 커밋, 동기화 항목 생성으로 구성합니다. 비공개·공유 저장소의 접근 가능 여부는 토큰·조직 권한에 따라 달라집니다.

터미널은 제목·홈 버튼, 세션 탭·추가 버튼, 터미널 영역, 저장된 연결 팝오버를 사용합니다. 헤더·탭·카드 진입과 팝오버 목록 모션이 있습니다. Electron에서 네이티브 셸을 실행하며 브라우저 HTML은 모양과 예제 입력만 재현합니다.

## 14. 서버 업데이터

상단 계정과 도구, 서버·운영 웹페이지·일일 보고 요약, 세 개 탭의 본문으로 구성합니다. 서버 카드에는 배포 버전·실행 상태·업데이트 단계·시작·중지·로그 등의 동작을 둡니다.

웹 점검에는 정상·주의·실패·점검 중 상태, 시각, 지연 시간, 재시도 및 검사 범위를 표시합니다. 메뉴 자동 탐색·필수 경로·HTTP·인증서 확인을 구분합니다. 점검 중에는 상태 점에 펄스를 사용합니다.

일일 보고 행은 펼치기 전에도 제목과 요약을 읽을 수 있어야 하며 펼치면 상세가 나타납니다. 긴 보고 목록에서 행 높이를 줄여 내용을 잘라내지 않습니다.

## 15. 하단 알림과 공통 상태

업데이트·파일 전송·동기화·음악·AI 작업은 같은 하단 알림 도크를 사용합니다. 기본 높이는 60px이며 앞쪽 알림, 뒤쪽 대기 알림, 숨겨진 알림 순서로 쌓입니다.

| 동작 | 현재 구현 |
| --- | --- |
| 알림 진입 | 작은 원형 면이 나타난 뒤 폭이 늘어남 |
| 폭·높이 변화 | 대체로 600ms, 컴포넌트별 탄성 곡선 |
| 표시 순서 | 20ms 후 visible, 550ms 후 expanded |
| 상세 펼치기 | aria-expanded와 inert를 갱신하며 본문 높이에 맞춤 |
| 다음 알림 보기 | 위로 드래그하거나 뒤쪽 알림 선택, 230ms 순서 변경 |
| 포인터 조작 | 8px 이동부터 드래그 판별, 위로 40px / 아래로 50px 임계 |
| 성공·실패 | 아이콘·색·문구로 함께 전달 |
| 로딩 | 공통 18px 회전 링, 기본 850ms 반복, 접근성 설명 유지 |

오류 메시지와 실제 데이터는 로딩 표시로 가리지 않아야 합니다. 미정 사용량과 알 수 없는 수치는 0으로 표시하지 않습니다.

## 16. 설정과 플랫폼

설정은 계정·런처·미디어·동기화 영역으로 나뉩니다. 테마, 메뉴 막대·트레이, 자동 시작, 파일 작업 확인, 압축 위치, 동기화 충돌, 미디어 폴더 등을 관리합니다.

Mac은 상단 시스템 타이틀 영역을 별도로 확보합니다. Windows·Linux는 해당 시스템 창 장식을 사용합니다. 공통 UI는 앱 안에서 유지하되 시스템 글꼴·창 제어·네이티브 셸 동작은 플랫폼에 따릅니다.

배포 형식은 Windows x64 MSI, Mac Apple Silicon DMG, Linux x64 DEB입니다. Linux DEB는 Ubuntu·Debian 계열 대상이며 현재 자동 설치 업데이트는 지원하지 않습니다.

## 17. 모션 규칙과 접근성

공통 컨트롤 변화는 150ms ease-out입니다. 페이지는 cubic-bezier(.22,1,.36,1), 타일은 cubic-bezier(.34,1.56,.64,1)을 주로 사용합니다.

| 대상 | 시간·효과 |
| --- | --- |
| 페이지 나가기 | 300ms, 위로 10px·0.985배·블러 4px |
| 페이지 들어오기 | 550ms, 지연 260ms, 아래 18px·0.985배·블러 6px |
| 타일 등장 | 600ms, 아래 14px·0.6배에서 시작 |
| 타일 반응 | 450ms 이동·스케일, 누름은 120ms |
| 파일 사이드바 | 500ms, 왼쪽 28px에서 들어옴 |
| 파일 영역 | 600ms, 지연 120ms, 0.94배에서 시작 |
| 우클릭 메뉴 | 등장 300ms, 사라짐 150ms, 행별 350ms |
| NAS 탭 | 360ms 가로 이동 |
| 터미널 | 헤더 600ms, 탭 500ms, 카드 700ms |
| 음악 이퀄라이저 | 1초 반복, 막대별 위상 차이 |
| 공통 스피너 | 850ms 선형 반복 |
| AI 대기 점 | 1초 반복 |
| 테마 | 손잡이 이동·파동·광선·별 모션 |

시스템의 prefers-reduced-motion을 존중합니다. 현재 CSS에는 전체 애니메이션·전환을 끄는 규칙과 일부 후기 선언의 예외가 함께 있으므로 실제 렌더링을 기준으로 확인합니다. 공통 로딩은 줄이기 상태에서 느린 회전 규칙이 선언되어 있으나 전역 animation:none !important가 우선할 수 있습니다. HTML 가이드의 모션 줄이기 버튼은 내부의 모든 모션을 명시적으로 끕니다.

키보드 포커스, Escape 닫기, 탭 이동, aria-selected·aria-expanded·aria-busy, 비활성 영역의 inert를 유지합니다. HTML 가이드는 예제 화면이라 실제 인증·권한 검사를 대체하지 않습니다.

## 18. 구현 위치와 갱신

| 구현 | 경로 |
| --- | --- |
| 공통 스타일·테마별 색·대부분의 모션 | src/ui/styles/style.css |
| 화면 상태·탐색·미디어·AI·알림 | src/ui/app.js |
| 아이콘 | src/ui/shared/icons.js |
| 반응형 홈 배치 | src/ui/shared/home-layout.js |
| 공통 로딩·뒤로가기 | src/ui/shared/ui-feedback.js |
| 알림 쌓기·드래그·포커스 | src/ui/shared/notice-dock.js |
| NAS 관리 창 | src/ui/nas/admin-ui.js |
| 메일 | src/ui/mail/mail-ui.js |
| 서버 대시보드 | src/ui/server/dashboard.js |
| 동기화 폴더·GitHub | src/ui/workspace/workspace-ui.js |
| 터미널 | src/ui/terminal/terminal-ui.mjs |
| 미디어·문서 미리보기 | src/ui/media/preview-ui.mjs |
| 가이드 빌드 | scripts/build-design-guide.py |
| 가이드 예제 데이터 | docs/design/demo-fixture.js |

가이드는 자동으로 제품에 적용되는 디자인 파일이 아닙니다. 실제 앱 변경 후 scripts/build-design-guide.py를 실행해 HTML에 포함된 UI와 모션 목록을 갱신합니다. 예제 데이터는 공개 가능한 임의 데이터만 사용합니다.

## 19. 모바일

`html[data-device="iphone"]` 또는 `html[data-device="galaxy"]`일 때만 적용되는 별도 레이어입니다. HTML 가이드 상단의 기기 선택에서 확인할 수 있습니다.

| 영역 | 모바일 규칙 |
| --- | --- |
| 하단 메뉴 | 홈 · 파일 · 동기화 · 편집 · 설정. 높이 62px, 반경 26px, safe-area 위에 띄움. 로그인·초기 설정에서는 숨김 |
| 상단 버튼 | 홈의 동기화·편집·설정 버튼과 각 화면의 홈 복귀 버튼을 하단 메뉴로 이동. 동기화 상태는 버튼의 점 색으로 표시 |
| 알림 · 아이폰 | 126×37 다이나믹 아일랜드 크기에서 시작 → 살짝 부풂 → 아래로 늘어나며 내용 표시 |
| 알림 · 갤럭시 | 14px 펀치홀에서 시작 → 42px 방울로 내려옴 → 상태바 아래에서 캡슐로 펼쳐짐 |
| 알림 색 | 카메라와 이어져 보이도록 두 테마 모두 검은 면 |
| 알림 제스처 | 탭하면 아래로 펼침, 위로 쓸면 접힘 또는 다음 알림. 대기 알림은 아래로 21px 겹침 |
| 화면 배치 | 홈 4열, 파일 3열, 메일 편지함은 가로 칩 + 2줄 목록, AI 대화 목록은 서랍, 설정 항목은 가로 칩, NAS 관리는 바텀 시트 |
| 입력 | 입력 글자 16px(iOS 자동 확대 방지), 키보드가 열리면 하단 메뉴 숨김, 파일은 길게 눌러 메뉴 |

모바일 레이어는 작은 터치 화면에서 자동 적용됩니다. 일반 데스크톱 창은 기존 배치를 유지하며, 가이드의 기기 선택에서 iPhone·Galaxy 예제를 확인할 수 있습니다. 기기 상태바와 카메라는 가이드에만 표시됩니다. Android 실행 파일과 NAS 연동은 별도 구현이 필요하며 이번 배포에는 APK를 포함하지 않습니다.

## 20. CSS 모션 전체 목록

현재 앱 CSS에서 추출한 모션 선언입니다.

저장소 관리자는 상단에 볼륨 기준 전체·사용 중·남은 용량을 요약하고, 도넛 그래프 카드에 사용률과 상세 메타데이터를 표시합니다. API에서 확인된 디스크·풀·볼륨 관계만 묶으며, RAID 용량을 물리 디스크마다 중복 합산하지 않습니다. 연결이나 용량을 확인할 수 없으면 대시와 확인 불가 안내를 표시합니다.

용량은 1,000 기준 B·KB·MB·GB·TB·PB로 표시합니다. 도넛은 75% 미만 주황, 75% 이상 노랑, 90% 이상 빨강이며, 새로고침 시 700ms 동안 채워집니다. 모션 줄이기에서는 애니메이션을 생략합니다.

<!-- MOTION -->
| 셀렉터 | 선언 |
| --- | --- |
| .nas-admin-track | transition = transform 360ms cubic-bezier(.22,.61,.36,1) |
| .nas-storage-arc | animation = nas-storage-fill 700ms var(--page-easing) both |
| .nas-storage-arc | animation = none |
| .nas-admin-track | transition = none |
| button | transition = background-color var(--control-motion), color var(--control-motion), scale var(--control-motion) |
| :is(input:not([type="checkbox"]), select, textarea) | transition = background-color var(--control-motion), border-color var(--control-motion) |
| .tile .icon | transition = translate 450ms var(--tile-spring), scale 450ms var(--tile-spring) |
| .tile .icon .ui-icon | transition = scale 450ms var(--tile-spring) |
| .tile:active:not(:disabled) .icon | transition-duration = 120ms |
| #home:not([hidden]) .tiles .icon | animation = tile-in 600ms var(--tile-spring) backwards · animation-delay = calc(var(--tile-delay, 100ms) + var(--tile-page-delay, 0ms)) |
| ::view-transition-group(root) | animation = none |
| ::view-transition-old(root) | animation = page-out 300ms var(--page-easing) both |
| ::view-transition-new(root) | animation = page-in 550ms var(--page-easing) 260ms both |
| html[data-browser-motion]::view-transition-new(root) | animation = none |
| html[data-browser-motion]::view-transition-group(browser-files), html[data-browser-motion]::view-transition-group(browser-sidebar) | animation = none |
| html[data-browser-motion="enter"]::view-transition-new(browser-sidebar) | animation = browser-sidebar-in 500ms var(--page-easing) both |
| html[data-browser-motion="enter"]::view-transition-new(browser-files) | animation = browser-files-in 600ms var(--page-easing) 120ms both |
| html[data-browser-motion="files"]::view-transition-old(browser-files) | animation = fade-out 300ms var(--page-easing) both |
| html[data-browser-motion="files"]::view-transition-new(browser-files) | animation = browser-folder-in 300ms var(--page-easing) both |
| .signin-form-area > :is(form, #server-login) | transition = opacity 180ms ease-out, transform 180ms ease-out |
| .signin-form-area > :is(form, #server-login)[inert] | transition = opacity 180ms ease-in, transform 180ms ease-in, visibility 0s linear 180ms |
| .signin-loading | animation = signin-loading-in 200ms ease-out 100ms both |
| .signin-spinner | animation = signin-spin .85s linear infinite |
| .nas-profiles .tile[aria-pressed="true"] .icon::after | animation = tile-selection-in 400ms var(--tile-spring) both |
| dialog[open], .terminal-commands:popover-open, .file-actions-menu:not([hidden]) | animation = panel-in 190ms ease-out both |
| dialog[open]::backdrop | animation = fade-in 190ms ease-out both |
| .update-bar:not([hidden]) | animation = update-in 350ms var(--update-easing) both |
| .update-bar[data-leaving] | animation = update-out 180ms ease-in both |
| .now-notice | transition = transform .5s var(--tile-spring), opacity .2s,
    width .6s cubic-bezier(.34,1.25,.64,1), height .6s cubic-bezier(.34,1.3,.64,1), border-radius .5s var(--page-easing) |
| .now-notice:not([data-visible]) | transition = transform .45s var(--page-easing), opacity .25s .1s, width .45s var(--page-easing), height .45s var(--page-easing) |
| .now-row | transition = opacity .2s |
| .now-notice[data-expanded] .now-row | transition = opacity .4s .3s var(--page-easing) |
| .now-ring-fill | transition = stroke-dashoffset .25s linear, stroke .4s |
| .now-chevron | transition = rotate .55s var(--tile-spring) |
| .now-detail | transition = opacity .25s, transform .4s var(--page-easing), visibility .25s |
| .now-notice[data-details-open] .now-detail | transition = opacity .4s .12s var(--page-easing), transform .55s .1s var(--tile-spring) |
| .update-progress span | transition = width .25s linear |
| .update-progress:not([aria-valuenow]) span | animation = transfer-progress 1.2s ease-in-out infinite alternate |
| .now-ring-icon > .ui-icon | animation = notice-icon-in .45s var(--tile-spring) |
| .now-text[data-change] | animation = notice-label-in .4s var(--page-easing) |
| .favorite-row | transition = background .25s |
| .file-card | transition = background-color var(--control-motion), border-color var(--control-motion) |
| *, *::before, *::after | animation = none !important · transition = none !important |
| ::view-transition-old(root), ::view-transition-new(root) | animation = none |
| .terminal-header | animation = terminal-rise .6s var(--page-easing) both |
| .terminal-tabs-bar | animation = terminal-rise .6s var(--page-easing) 70ms both |
| .terminal-tab:not(:first-child) | animation = terminal-tab-in .5s var(--tile-spring) both |
| .terminal-panel | animation = terminal-card-in .7s var(--page-easing) .15s both |
| .terminal-commands:popover-open | animation = terminal-panel-in .5s var(--tile-spring) both |
| .terminal-commands::backdrop | animation = fade-in .3s ease both |
| .terminal-commands:popover-open .terminal-command | animation = terminal-rise .45s var(--page-easing) var(--row-delay) both |
| .terminal-command button + button | transition = opacity .2s, background-color .2s |
| .terminal-command-arrow | transition = translate .3s var(--tile-spring) |
| .selection-bar > .selection-count | transition = background .4s, color .4s |
| .selection-bump | animation = selection-bump .4s var(--tile-spring) |
| .selection-bar button | transition = scale .3s var(--tile-spring), background .25s, color .25s, opacity .3s |
| .selection-icon-switch .ui-icon | animation = file-icon-pop .4s var(--tile-spring) |
| .file-toolbar-tip | transition = opacity .18s, transform .35s var(--tile-spring) |
| .file-actions-menu | animation = file-menu-in .3s var(--tile-spring) both |
| .file-actions-menu[data-closing] | animation = file-menu-out .15s ease-in forwards |
| .file-actions-menu button | animation = file-menu-item .35s var(--page-easing) both · animation-delay = calc(var(--item-index) * 24ms + 60ms) |
| .setting-switch[type="checkbox"] | transition = background-color var(--control-motion), border-color var(--control-motion) |
| .setting-switch::after | transition = translate var(--control-motion) |
| .usage-progress span | transition = width 450ms var(--tile-spring), background-color 180ms ease |
| .usage-step > * | animation = usage-rise 450ms var(--page-easing) both |
| .usage-step > :nth-child(2) | animation-delay = 55ms |
| .usage-step > :nth-child(3) | animation-delay = 110ms |
| .usage-step > :is(.usage-logo, .usage-check) | animation = usage-pop 600ms var(--tile-spring) both |
| .usage-check::after | animation = usage-draw 500ms 180ms var(--page-easing) both |
| .usage-options label:has(input:checked)::after | animation = tile-selection-in 400ms var(--tile-spring) both |
| .usage-progress span | transition = none |
| .server-view-switch > i | transition = transform .45s var(--tile-spring) |
| #server-monitor-summary.monitoring-live::before | animation = server-live-ring 2s ease-out infinite |
| .server-monitor-popover | transition = opacity .2s, transform .45s var(--tile-spring) |
| .server-monitor-popover .setting-switch::after | transition = translate .4s var(--tile-spring) |
| .server-register-collapse | transition = grid-template-rows .5s var(--page-easing), opacity .4s, margin .5s var(--page-easing) |
| .server-dashboard .server-monitor-card | animation = server-site-in .55s var(--tile-spring) both · animation-delay = calc(min(var(--site-index), 10) * 55ms + 120ms) · transition = transform .4s var(--tile-spring) |
| .server-monitor-card[data-removing] | animation = server-site-out .35s var(--page-easing) forwards |
| .server-monitor-card[data-tone="checking"] .server-site-dot | animation = server-check-pulse 1s infinite |
| .server-site-dot | transition = background .4s, box-shadow .4s |
| .server-site-latency span | transition = width .8s var(--page-easing), background .4s |
| .server-report-card | animation = server-report-in .55s var(--page-easing) both · animation-delay = calc(min(var(--report-index), 8) * 80ms + 150ms) |
| .server-report-toggle > .ui-icon | transition = rotate .5s var(--tile-spring) |
| .server-report-body | transition = grid-template-rows .55s var(--page-easing) |
| .music-art .ui-icon | transition = scale 600ms var(--tile-spring) |
| .music-equalizer i | animation = music-bars 1s ease-in-out infinite |
| .music-equalizer i:nth-child(2) | animation-delay = -.4s |
| .music-equalizer i:nth-child(3) | animation-delay = -.7s |
| #home | transition = none |
| .music-equalizer i | animation = none |
| /* AI chat layout */ .ai-home | transition = grid-template-columns 550ms var(--page-easing) |
| .ai-writing-dots i | animation = ai-writing 1s ease-in-out infinite |
| .ai-writing-dots i:nth-child(2) | animation-delay = 150ms |
| .ai-writing-dots i:nth-child(3) | animation-delay = 300ms |
| .ai-welcome | animation = panel-in 550ms var(--page-easing) both |
| .ai-drop-overlay | transition = opacity 250ms ease |
| .ai-sidebar | transition = translate 550ms var(--page-easing) |
| .ai-chat-menu:popover-open | animation = panel-in 190ms ease-out both |
| #notice-dock .now-notice[data-dragging] | transition = width .6s, height .6s, opacity .25s |
| .music-nowbar[data-details-open] .music-now-row | transition = opacity .2s |
| .music-nowbar button | transition = scale .3s var(--tile-spring), background .2s |
| .music-cover-enter | animation = music-cover-pop .5s var(--tile-spring) |
| .music-list-enter | animation = music-list-in .4s var(--page-easing) |
| .usage-options label | transition = transform .45s var(--tile-spring), border-color .25s, background .25s |
| .usage-demo-tile | animation = setup-tile 5s var(--tile-spring) infinite · animation-delay = calc(var(--k)*55ms) |
| .usage-demo-notice | animation = setup-notice 6s var(--tile-spring) infinite |
| .usage-demo-notice > * | animation = setup-notice-content 6s infinite |
| .usage-demo-tile, .usage-demo-notice, .usage-demo-notice > * | animation = none |
| .usage-step > * | animation = none |
| .mail-sidebar | animation = mail-sidebar-in .5s var(--page-easing) |
| .mail-list-panel | animation = mail-list-in .6s .12s var(--page-easing) both |
| .mail-star.active | animation = mail-star-pop .4s var(--tile-spring) |
| #mail-reading | animation = mail-reading-in .4s var(--page-easing) |
| .mail-accounts | animation = mail-list-in .4s var(--tile-spring) |
| .mail-compose | animation = mail-compose-in .5s var(--tile-spring) |
| .mail-syncing #mail-refresh .ui-icon | animation = mail-rotate .8s linear infinite |
| .mail-syncing .mail-toolbar::after | animation = mail-sync-line 1s var(--page-easing) infinite |
| .mail-removing | animation = mail-remove .33s var(--page-easing) forwards |
| .mail-page *, .mail-page *::after | animation = none!important · transition = none!important |
| .mail-protocol::before | transition = transform .5s var(--tile-spring) |
| #mail-test-status[data-phase="pending"]::before | animation = mail-rotate .8s linear infinite |
| .mail-open,.mail-row | transition = background .2s |
| /* ===================== 테마 토글 ===================== */   #settings-appearance | transition = background .5s ease, border-color .5s ease, box-shadow .5s ease |
| /* 트랙 전체에 은은한 배경 광원 */   #settings-appearance::before | transition = background .5s ease |
| /* 움직이는 노브(활성 아이콘 뒤 원) */   #settings-appearance .knob | transition = transform .55s cubic-bezier(.34, 1.56, .64, 1),
                box-shadow .5s ease, background .5s ease |
| #settings-appearance.pulse .ripple | animation = appearanceRipple .6s ease-out |
| /* 아이콘 */   #settings-appearance .theme-symbol | transition = color .4s ease, filter .4s ease, opacity .4s ease, transform .6s cubic-bezier(.34,1.56,.64,1) |
| /* 활성: 해(라이트) = 주황 / 달(다크) = 노랑, 빛나게 */   #settings-appearance[aria-checked="false"] .sun | animation = appearanceGlowSun 2.4s ease-in-out infinite |
| #settings-appearance[aria-checked="true"] .moon | animation = appearanceGlowMoon 2.8s ease-in-out infinite |
| #settings-appearance[aria-checked="false"] .sun .rays | animation = appearanceSpin 9s linear infinite |
| /* 달 주변 반짝이는 별 (다크 모드에서만) */   #settings-appearance .star | transition = opacity .4s ease, transform .4s ease |
| #settings-appearance[aria-checked="true"] .star | animation = appearanceTwinkle 2.2s ease-in-out infinite |
| #settings-appearance[aria-checked="true"] .s2 | animation-delay = .7s |
| #settings-appearance[aria-checked="true"] .s3 | animation-delay = 1.3s |
| #settings-appearance:active .knob | transition-duration = .2s |
| #settings-appearance *, #settings-appearance | animation = none !important · transition-duration = .01ms !important |
| .server-tabs [role="tab"] | transition = background .2s, border-color .2s |
| .server-dashboard .server-report-card | animation-duration = .25s |
| #ai-task-notice[data-phase="pending"] #ai-task-icon .ui-icon | animation = ai-task-pulse 1.8s ease-in-out infinite |
| #ai-task-icon .ui-icon | animation = none !important |
| [data-loading-ui]::before | animation = signin-spin .85s linear infinite |
| [data-loading-ui]::before | animation-duration = 2s |
| html[data-device][data-m-tabs] #m-tabbar | transition = translate .35s var(--page-easing), opacity .25s |
| #m-tabbar button | transition = color .2s, background-color .25s, scale .3s var(--tile-spring) |
| #m-tabbar [data-m-tab="sync"][data-running] .m-sync-orb .ui-icon | animation = signin-spin 1s linear infinite |
| html[data-device] #notice-dock .now-notice | transition = top .6s cubic-bezier(.34,1.25,.64,1), transform .5s var(--tile-spring), opacity .18s,
    width .6s cubic-bezier(.34,1.22,.64,1), height .6s cubic-bezier(.34,1.25,.64,1),
    padding .55s var(--page-easing), border-radius .5s var(--page-easing) |
| html[data-device] #m-tabbar, html[data-device] #notice-dock .now-notice, html[data-device] #m-tabbar * | transition = none !important · animation = none !important |

키프레임 이름

`nas-storage-fill`, `tile-in`, `page-out`, `page-in`, `browser-sidebar-in`, `browser-files-in`, `browser-folder-in`, `fade-out`, `signin-spin`, `signin-loading-in`, `tile-selection-in`, `panel-in`, `fade-in`, `transfer-progress`, `notice-icon-in`, `notice-label-in`, `update-in`, `update-out`, `terminal-rise`, `terminal-tab-in`, `terminal-card-in`, `terminal-panel-in`, `selection-bump`, `file-icon-pop`, `file-menu-in`, `file-menu-out`, `file-menu-item`, `usage-rise`, `usage-pop`, `usage-draw`, `server-live-ring`, `server-check-pulse`, `server-site-in`, `server-site-out`, `server-report-in`, `music-bars`, `ai-writing`, `music-cover-pop`, `music-list-in`, `setup-tile`, `setup-notice`, `setup-notice-content`, `mail-sidebar-in`, `mail-list-in`, `mail-reading-in`, `mail-compose-in`, `mail-star-pop`, `mail-rotate`, `mail-sync-line`, `mail-remove`, `appearanceRipple`, `appearanceSpin`, `appearanceGlowSun`, `appearanceGlowMoon`, `appearanceTwinkle`, `ai-task-pulse`
