# NAS 파일·폴더 공유

파일 스테이션에서 파일 또는 폴더 하나를 선택하고 공유 아이콘 또는 우클릭의 **공유 링크 만들기**를 누른다. 선택한 경로를 확인한 뒤 비밀번호·만료일을 선택적으로 지정하고 생성한다. 생성된 주소는 **링크 복사**로 복사한다. 항목을 바꿔 다시 열면 이전 링크·비밀번호·만료일은 초기화한다.

Rust 실행부가 현재 NAS 세션으로 항목이 해당 폴더에 존재하는지 다시 확인하고 Synology `SYNO.FileStation.Sharing` v3의 `create`를 요청한다. NAS가 발급한 링크를 그대로 반환하며, 생성 권한은 DSM 계정 권한을 따른다. WebDAV/다른 클라우드는 이 메뉴를 표시하지 않는다. 공유 링크가 생성된 뒤에는 NAS의 공유 링크 관리자에서 관리·해제할 수 있다. 현재 런처 창은 새 링크 생성·복사를 지원하며 DSM 사용자별 보안 공유·QR 코드·기존 링크 편집은 제공하지 않는다.

API 근거: https://global.download.synology.com/download/Document/Software/DeveloperGuide/Package/FileStation/All/enu/Synology_File_Station_API_Guide.pdf (Sharing create).
