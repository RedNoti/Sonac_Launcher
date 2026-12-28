# macOS NAS 키체인 접근

NAS의 영구 로그인 정보는 기존 OS Keychain 서비스에 그대로 보관한다. 앱 프로세스가 한 번 읽거나 저장한 유효한 NAS 항목은 제한된 메모리 캐시에서 재사용한다. NAS 전환 시 같은 항목을 다시 읽거나 같은 비밀번호·장치 토큰을 다시 쓰지 않으며, 변경된 토큰은 정상적으로 갱신한다. 캐시에는 NAS 항목만 포함하며 웹뷰·설정 백업·파일에 내보내지 않는다.

캐시 항목은 최대 64개이며 삭제·교체·캐시 비우기 시 zeroize한다. NAS 등록 삭제 시 해당 캐시도 먼저 제거한다. 정상 앱 종료 시 메모리 캐시를 비우며, 다음 실행은 다시 키체인을 조회한다. 거부·실패·없는 항목은 성공한 자격 증명으로 캐시하지 않는다. Windows·Linux·iOS의 저장 동작과 키체인 접근 권한은 변경하지 않는다.

## 서명에 따른 한계

2026-12-26 점검에서 설치된 Mac 앱은 Signature=adhoc, TeamIdentifier=not set, designated requirement=cdhash 상태였고, 로컬 코드 서명 인증서는 0개였다. 이 상태는 앱 업데이트마다 안정적인 서명 식별자를 제공하지 않는다. 업데이트를 거쳐 기존 키체인 허용을 유지하려면 같은 발급자·앱 식별자로 서명하는 배포 경로와 코드 서명 인증서가 필요하다. 업데이트 매니페스트 서명 키와 Apple 앱 코드 서명 인증서는 서로 다르다.

이번 변경은 앱 실행 중 NAS 전환과 불필요한 재저장에 따른 반복 접근을 줄인다. 앱을 새로 실행했을 때의 첫 접근, 잠긴 키체인, OS 승인 거부, 업데이트 후 다른 코드 식별자로 인식되는 경우의 인증창까지 없앤다고 보장하지 않는다. 실제 사용자 키체인 항목을 열거나 권한을 변경하는 검증은 수행하지 않는다. 테스트는 가짜 저장소로 조회·쓰기 횟수, 변경된 비밀번호 갱신, 삭제·실패·프로세스 재시작·캐시 제한을 확인한다.

Apple 문서: [Code Signing In Depth](https://developer.apple.com/library/archive/technotes/tn2206/_index.html), [Inside Code Signing: Requirements](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements/).
