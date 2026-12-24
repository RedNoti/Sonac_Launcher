'use strict';

(async () => {
  const invoke = window.benchmarkHost?.invoke ?? window.__TAURI__.core.invoke;
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const until = async condition => {
    const deadline = performance.now() + 10000;
    while (!condition()) {
      if (performance.now() > deadline) throw new Error('파일 스테이션을 표시하지 못했습니다.');
      await frame();
    }
  };
  const report = (phase, data = {}) => invoke('benchmark_report', { report: { phase, ...data } });
  const rounded = number => Math.round(number * 10) / 10;
  const results = document.getElementById('browser-results');
  async function scroll(duration) {
    const frames = [];
    const start = await frame();
    let last = start;
    while (last - start < duration) {
      const now = await frame();
      results.scrollTop = ((now - start) * 3) % (results.scrollHeight - results.clientHeight);
      frames.push(now - last);
      last = now;
    }
    const ordered = frames.toSorted((a, b) => a - b);
    return {
      frames: frames.length,
      p95Ms: rounded(ordered[Math.ceil(0.95 * ordered.length) - 1]),
      over50Ms: frames.filter(ms => ms > 50).length
    };
  }

  try {
    await until(() => document.visibilityState === 'visible' && !document.getElementById('home').hidden);
    await frame();
    await frame();
    await report('home', { webStartupMs: rounded(performance.now()) });

    const start = performance.now();
    enterBrowser('remote', '/Benchmark');
    await until(() => document.querySelectorAll('#browser-results [data-file-path]').length >= 1500 &&
      results.getAttribute('aria-busy') !== 'true');
    await frame();
    await frame();
    await report('files', { entries: 1500, listMs: rounded(performance.now() - start) });

    // Let tile and folder entrance animations finish before measuring scrolling.
    await new Promise(resolve => setTimeout(resolve, 500));
    const idle = await scroll(1800);
    const copy = invoke('benchmark_copy');
    const duringCopy = await scroll(1800);
    const transfer = await copy;
    if (transfer.bytes !== 64 * 1024 ** 2 || transfer.elapsedMs < 1800) throw new Error('파일 쓰기 벤치마크가 스크롤 구간을 채우지 못했습니다.');
    await report('finished', { idle, duringCopy, transfer });
  } catch (error) {
    await report('error', { message: String(error) });
  }
})();
