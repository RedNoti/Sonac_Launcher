# 앱 아이콘

사용자가 제공한 ALPHA 로고를 사용합니다.

- `app.png`: 제공받은 1000×1000 원본. 이미지 내용과 원본 바이트를 보존합니다.
- `dock.png`: 동일 그림을 1024×1024 RGBA로 변환한 네이티브 공용 PNG.
- `windows-icon.png`: 기존 ALPHA 로고에 약 20% 반경의 투명한 둥근 모서리를 적용한 Windows 전용 원본.
- `app.ico`: `windows-icon.png`에서 생성한 Windows용 16·24·32·48·64·256 크기 아이콘.
- `app.icns`: Mac용 여러 해상도의 아이콘. DMG 커스텀 아이콘 검사도 이 파일을 사용합니다.

형식 변환은 Tauri CLI의 `icon` 명령으로 수행했습니다. 로그인 화면의 라이트·다크 브랜드 이미지와 메뉴 막대용 그림은 별도 용도라 유지합니다.

Windows ICO 재생성: `npx tauri icon src/ui/assets/windows-icon.png --output /tmp/sonac-windows-icons` 실행 후 생성된 `icon.ico`를 `app.ico`로 복사합니다.
