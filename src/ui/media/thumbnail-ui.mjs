const WIDTH = 256, HEIGHT = 176;
function canvasFor(width, height) {
  const scale = Math.min(WIDTH / width, HEIGHT / height, 1);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  return canvas;
}
function blobFrom(canvas, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (signal.aborted) reject(signal.reason);
    else if (blob) resolve(blob);
    else reject(Error('썸네일을 만들 수 없습니다.'));
  }, 'image/webp', .82));
}
async function imageThumbnail(blob, signal) {
  const url = URL.createObjectURL(blob);
  const image = new Image();
  const cancel = () => { image.src = ''; };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    image.src = url;
    await image.decode();
    signal.throwIfAborted();
    if (!image.naturalWidth || !image.naturalHeight) throw Error('이미지를 읽을 수 없습니다.');
    const canvas = canvasFor(image.naturalWidth, image.naturalHeight);
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    return await blobFrom(canvas, signal);
  } finally {
    signal.removeEventListener('abort', cancel);
    image.src = ''; URL.revokeObjectURL(url);
  }
}
async function pdfThumbnail(bytes, signal) {
  const pdf = await import('../vendor/pdfjs/build/pdf.min.mjs');
  signal.throwIfAborted();
  const resources = new URL('../vendor/pdfjs/', import.meta.url).href;
  const port = new Worker(resources + 'build/pdf.worker.min.mjs', { type: 'module' });
  const worker = new pdf.PDFWorker({ port });
  const task = pdf.getDocument({data: bytes, worker, isEvalSupported:false, useWorkerFetch:false,
    cMapUrl:resources+'cmaps/', cMapPacked:true, standardFontDataUrl:resources+'standard_fonts/',
    wasmUrl:resources+'wasm/', iccUrl:resources+'iccs/'});
  const cancel = () => { void task.destroy().catch(() => {}); };
  signal.addEventListener('abort',cancel,{once:true});
  try {
    const documentPDF = await task.promise;
    signal.throwIfAborted();
    const page = await documentPDF.getPage(1);
    const original = page.getViewport({scale:1});
    const canvas = canvasFor(original.width, original.height);
    const viewport = page.getViewport({scale:canvas.width/original.width});
    await page.render({canvas,viewport}).promise;
    return await blobFrom(canvas,signal);
  } finally {
    signal.removeEventListener('abort',cancel);
    await task.destroy().catch(() => {}); worker.destroy(); port.terminate();
  }
}
async function documentText(item, bytes) {
  if (item.kind === 'text') return new TextDecoder().decode(bytes).slice(0,1000);
  const {unzipSync} = await import('../vendor/fflate.mjs');
  const xml = unzipSync(bytes,{filter:file=>file.name==='word/document.xml' && file.originalSize<=4*1024*1024})['word/document.xml'];
  if (!xml) throw Error('문서 썸네일을 만들 수 없습니다.');
  const raw = new TextDecoder().decode(xml);
  if (/<!DOCTYPE/iu.test(raw)) throw Error('지원하지 않는 문서입니다.');
  const doc = new DOMParser().parseFromString(raw,'application/xml');
  if (doc.querySelector('parsererror')) throw Error('문서를 읽을 수 없습니다.');
  return [...doc.getElementsByTagNameNS('*','p')].slice(0,20).map(p=>
    [...p.getElementsByTagNameNS('*','t')].map(t=>t.textContent).join('')).join('\n').slice(0,1000);
}
export async function renderThumbnail(item, signal) {
  if (!item || !['image','pdf','text','word'].includes(item.kind)) return;
  const bytes = Uint8Array.from(atob(item.data), char=>char.charCodeAt(0));
  signal.throwIfAborted();
  if (item.kind==='image') return imageThumbnail(new Blob([bytes],{type:item.mime}),signal);
  if (item.kind==='pdf') return pdfThumbnail(bytes,signal);
  const text = await documentText(item,bytes);
  signal.throwIfAborted();
  const canvas = canvasFor(140,176), context = canvas.getContext('2d');
  context.fillStyle='#f6f7fa';context.fillRect(0,0,canvas.width,canvas.height);
  context.fillStyle='#394455';context.font='9px system-ui';context.textBaseline='top';
  let line='', row=0;
  for (const char of text) {
    if (char==='\n' || context.measureText(line+char).width>canvas.width-20) {
      context.fillText(line,10,12+row*13);line='';if(++row>=12)break;
    }
    if(char!=='\n' && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(char))line+=char;
  }
  if(row<12)context.fillText(line,10,12+row*13);
  return blobFrom(canvas,signal);
}
