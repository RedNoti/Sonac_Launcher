#!/usr/bin/env python3
"""Build two self-contained design documents from the current app and public demo fixtures."""
from pathlib import Path
import re, json, base64, html, subprocess
ROOT=Path(__file__).resolve().parents[1]
UI=ROOT/'src/ui';DOC=ROOT/'docs'
css=(UI/'styles/style.css').read_text()
def tokens(block):
 return dict(re.findall(r'--([\w-]+)\s*:\s*([^;]+);',block))
dark=tokens(css.split('}',1)[0])
match=re.search(r':root\[data-theme="light"\]\s*\{([^}]+)',css)
light=tokens(match[1]) if match else {}
roles=['bg','panel','card','tonal','overlay','line','border','text','muted','blue','focus','good','warning','error']
table='| 변수 | 다크 | 라이트 |\n| --- | --- | --- |\n'+'\n'.join(f'| --{key} | `{dark.get(key,"—")}` | `{light.get(key,dark.get(key,"—"))}` |' for key in roles)
rules=[]
for m in re.finditer(r'([^{}]+)\{([^{}]*)\}',css):
 selector=m[1].strip()
 declarations=re.findall(r'(?<!-)\b(animation(?:-delay|-duration)?|transition(?:-duration)?)\s*:\s*([^;]+)',m[2])
 if declarations and not selector.startswith(('from','to','0%','50%','100%')):
  rules.append('| '+selector.replace('|','&#124;').replace('\n',' ')+' | '+' · '.join(k+' = '+v.strip() for k,v in declarations).replace('|','&#124;')+' |')
inventory='| 셀렉터 | 선언 |\n| --- | --- |\n'+'\n'.join(rules)+'\n\n키프레임 이름\n\n'+', '.join('`'+name+'`' for name in dict.fromkeys(re.findall(r'@keyframes\s+([\w-]+)',css)))
mdpath=DOC/'sonac-launcher-design.md'
md=mdpath.read_text()
md=re.sub(r'<!-- TOKENS -->.*?(?=\n\n테마 토글)',lambda m:'<!-- TOKENS -->\n'+table,md,flags=re.S)
md=md.split('<!-- MOTION -->')[0]+'<!-- MOTION -->\n'+inventory+'\n'
mdpath.write_text(md)
# Minimal Markdown renderer for this deliberately flat document.
def inline(value):
 value=html.escape(value)
 value=re.sub(r'`([^`]+)`',r'<code>\1</code>',value)
 value=re.sub(r'\[([^]]+)\]\(([^)]+)\)',r'<a href="\2">\1</a>',value)
 return value
parts=[];lines=md.splitlines();i=0
while i<len(lines):
 line=lines[i]
 if line.startswith('<!--') or not line.strip():i+=1;continue
 if line.startswith('|'):
  rows=[]
  while i<len(lines) and lines[i].startswith('|'):
   cells=[c.strip() for c in lines[i].strip('|').split('|')]
   if not all(re.fullmatch(r'[- :]+',c) for c in cells):rows.append(cells)
   i+=1
  parts.append('<div class="guide-table"><table>'+''.join('<tr>'+''.join('<'+('th' if j==0 else 'td')+'>'+inline(c)+'</'+('th' if j==0 else 'td')+'>' for c in row)+'</tr>' for j,row in enumerate(rows))+'</table></div>');continue
 heading=re.match(r'^(#{1,3}) (.*)',line)
 if heading:
  level=len(heading[1]);anchor='section-'+re.sub(r'[^\w-]+','-',heading[2]);parts.append(f'<h{level} id="{anchor}">'+inline(heading[2])+f'</h{level}>')
 else:parts.append('<p>'+inline(line)+'</p>')
 i+=1
content='\n'.join(parts)
revision=subprocess.check_output(['git','rev-parse','--short','HEAD'],cwd=ROOT,text=True).strip()
# Bundle the app HTML, scripts, CSS and brand images. No server or sibling assets are needed.
app=(UI/'index.html').read_text()
app=re.sub(r'\s*<meta http-equiv="Content-Security-Policy"[^>]*>','',app)
app=re.sub(r'<link rel="stylesheet" href="styles/style.css">','<style>'+css.replace('</style','<\/style')+'\n.guide-no-motion *, .guide-no-motion *::before, .guide-no-motion *::after {animation:none!important;transition:none!important}</style>',app)
scripts=[]
def collect(m):
 name=m[1]
 if name=='preview/browser-preview.js':return ''
 scripts.append((UI/name).read_text());return ''
app=re.sub(r'<script(?: defer)? src="([^"]+)"></script>',collect,app)
fixture=(DOC/'design/demo-fixture.js').read_text()
# Fixtures are provided before app initialization. Other scripts retain the product's order.
idx=next(i for i,s in enumerate(scripts) if "const api = window.launcher" in s)
scripts.insert(idx,fixture)
scripts.append((DOC/'design/demo-scenes.js').read_text())
scripts.append((DOC/'design/mobile-preview.js').read_text())
app=app.replace('</style>',(DOC/'design/mobile-preview.css').read_text()+'</style>',1)
preview_module='data:text/javascript;base64,'+base64.b64encode((UI/'media/preview-ui.mjs').read_bytes()).decode()
scripts=[source.replace("import('./media/preview-ui.mjs')", "import("+json.dumps(preview_module)+")") for source in scripts]
app=app.replace('</body>',''.join('<script>'+s.replace('</script','<\/script')+'</script>' for s in scripts)+'</body>')
for path in (UI/'assets').glob('*.png'):
 data='data:image/png;base64,'+base64.b64encode(path.read_bytes()).decode()
 app=app.replace('assets/'+path.name,data)
scenes=[
 ('home','홈','홈 진입과 타일 반응, 화면 크기에 따른 배치를 확인하세요.'),
 ('login','로그인','저장된 NAS 선택과 로그인 진행 상태를 확인하세요. 예제 계정만 사용합니다.'),
 ('setup','기능 선택','단계 이동과 선택 타일의 반응을 확인하세요.'),
 ('files','파일 스테이션','파일 선택·우클릭·폴더 이동을 눌러 보세요. 실제 파일 작업은 수행하지 않습니다.'),
 ('sync','동기화 알림','진행 알림이 자동으로 표시됩니다. 완료 후 펼치면 폴더별 성공과 실패가 보입니다.'),
 ('nas-resources','리소스 모니터','CPU·메모리·네트워크를 확인하고 세 탭을 이동해 보세요.'),
 ('nas-logs','로그 센터','날짜별 로그, link up·down과 다음 페이지를 확인하세요.'),
 ('nas-storage','저장소 관리자','볼륨·풀·디스크 상태와 용량 표를 확인하세요.'),
 ('video','영상 플레이어','플레이어 배치와 목록을 보여줍니다. 실제 NAS 영상은 포함하지 않습니다.'),
 ('music','음악 플레이어','폴더·트랙·반복·셔플 등 컨트롤 배치를 확인하세요. 음원은 포함하지 않습니다.'),
 ('mail','메일','별표·메일 읽기·새 메일 작성·검색을 눌러 보세요. 발송은 시뮬레이션입니다.'),
 ('ai','AI 채팅','메시지를 보내면 예제 답변이 스트리밍됩니다. 홈으로 이동하면 작업 알림이 표시됩니다.'),
 ('github','GitHub','계정·추적 저장소·동기화 연결 구성을 확인하세요.'),
 ('terminal','터미널','help·pwd·ls의 예제 입력과 세션 탭 추가를 확인하세요. 시스템 명령은 실행하지 않습니다.'),
 ('server','서버 업데이터','실행·중지 상태와 로그, 세 개의 요약·탭 구성을 확인하세요.'),
 ('monitoring','웹 모니터링','정상·실패·응답 시간과 점검 경로 표시를 확인하세요.'),
 ('reports','일일 보고','보고 행을 눌러 펼침과 상세 내용을 확인하세요.'),
 ('settings','설정','테마 토글과 파일 작업·충돌 확인 설정을 조작해 보세요.'),
 ('components','공통 요소·아이콘','버튼·입력·상태·색상과 실제 SVG 아이콘을 한곳에서 확인하세요.'),
 ('sync-settings','동기화 설정','동기화 폴더와 그룹을 확인하세요.')
]
payload=json.dumps({'app':app,'scenes':scenes},ensure_ascii=False).replace('<','\\u003c')
template=(DOC/'design/guide-shell.html').read_text()
release=json.loads((ROOT/'package.json').read_text())['releaseVersion']
htmlout=template.replace('{{PAYLOAD}}',payload).replace('{{SPEC}}',content).replace('{{RELEASE}}',release).replace('{{REVISION}}',revision)
(DOC/'sonac-launcher-design.html').write_text(htmlout)
(DOC/'index.html').write_text('<!doctype html><html lang="ko"><meta charset="utf-8"><title>SONAC 디자인 가이드</title><meta http-equiv="refresh" content="0;url=sonac-launcher-design.html"><a href="sonac-launcher-design.html">현재 디자인·모션 가이드 열기</a></html>')
print('Built',len(htmlout.encode()),'bytes,',len(scenes),'scenes,',len(rules),'motion rules')
