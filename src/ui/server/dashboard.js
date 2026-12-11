'use strict';

function serverDashboardSummary(account) {
  const files = account?.files ?? [];
  const monitoring = account?.monitoring;
  const targets = monitoring?.targets ?? [];
  const serverTone = file => file.phase === 'running' ? 'good' : ['failed', 'stopped'].includes(file.phase) ? 'bad'
    : ['downloading', 'extracting', 'starting', 'stopping'].includes(file.phase) ? 'warn' : 'idle';
  const siteTone = target => target.latest?.status === 'healthy' && Number.isFinite(target.latest.at) && Date.now() - target.latest.at > 180000 ? 'idle'
    : target.latest?.status === 'down' ? 'bad' : target.latest?.status === 'degraded' || target.latest?.latencyMs > 3000 ? 'warn'
    : target.latest?.status === 'healthy' ? 'good' : 'idle';
  const worst = tones => tones.includes('bad') ? 'bad' : tones.includes('warn') ? 'warn' : tones.includes('idle') || !tones.length ? 'idle' : 'good';
  const history = [...(monitoring?.dailyReports ?? []), ...(monitoring?.latestReport ? [monitoring.latestReport] : [])].sort((a, b) => b.at - a.at);
  const report = history[0];
  return {
    server: { tone: worst(files.map(serverTone)), text: files.filter(file => file.phase === 'running').length + ' / ' + files.length + ' 실행 중' },
    web: { tone: worst(targets.map(siteTone)), text: targets.filter(target => siteTone(target) === 'good').length + ' / ' + targets.length + ' 정상', checked: Math.max(0, ...targets.map(target => target.latest?.at ?? 0)) },
    report: { tone: report ? report.down || report.degraded ? 'warn' : 'good' : 'idle', text: report ? report.down ? '최근 다운 ' + report.down + '건' : report.degraded ? '최근 지연 ' + report.degraded + '건' : '최근 정상 운영' : '아직 보고 없음', latest: report },
    serverTone, siteTone
  };
}

if (typeof module !== 'undefined') module.exports = { serverDashboardSummary };
