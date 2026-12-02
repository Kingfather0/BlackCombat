// 블랙컴뱃 공식 "선수별 전적(LATEST MATCHES)" 자동 수집 스크립트 (GitHub Actions에서 매일 실행)
// 1) 랭킹 페이지에서 선수별 상세 페이지 번호(seq)와 닉네임을 수집하고
// 2) 각 선수의 상세 페이지(https://www.blackcombat-official.com/fighter/<seq>)에서
//    경기 이력(대회명 · 승/패 · 상대 · 마무리 방법)을 긁어 records.json으로 저장한다.
// 실패한 선수(및 경기가 0건으로 파싱된 선수)는 이전 records.json의 데이터를 그대로 유지하며(부분 갱신),
// 랭킹 파싱 자체가 비정상이면 아무것도 쓰지 않고 종료 코드 1로 끝난다.
const fs = require('fs');

const BASE = 'https://www.blackcombat-official.com';
const RANKING = BASE + '/ranking.php?type=fighter';
const OUT = 'records.json';

function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ');
}
function stripTags(s) {
  return decodeEntities(String(s).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
async function fetchHtml(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (records-bot)' } });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + url);
  const buf = Buffer.from(await res.arrayBuffer());
  const head = buf.slice(0, 2048).toString('latin1');
  const cs = (head.match(/charset\s*=\s*["']?([\w-]+)/i) || [])[1] || 'utf-8';
  return new TextDecoder(/euc[-_]?kr|ks_c/i.test(cs) ? 'euc-kr' : 'utf-8').decode(buf);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 랭킹 페이지에서 [ {seq, nick, real} ] 목록 추출
function parseRoster(html) {
  const roster = [];
  const seen = new Set();
  const re = /fighter\/(\d+)/g;
  const hits = [];
  let m;
  while ((m = re.exec(html)) !== null) hits.push({ seq: m[1], idx: m.index });
  for (let i = 0; i < hits.length; i++) {
    const end = i + 1 < hits.length ? hits[i + 1].idx : Math.min(html.length, hits[i].idx + 4000);
    const frag = html.slice(hits[i].idx, end);
    const nick = (frag.match(/fighter_name"[^>]*>([^<]+)</) || [])[1];
    const real = (frag.match(/ring_name"[^>]*>([^<]*)</) || [])[1] || '';
    if (nick && !seen.has(hits[i].seq)) {
      seen.add(hits[i].seq);
      roster.push({ seq: hits[i].seq, nick: stripTags(nick), real: stripTags(real) });
    }
  }
  return roster;
}

// [구버전] 선수 상세 페이지의 옛 마크업(class="match_list" > li) 파서 — 새 마크업 파서가 0건일 때만 폴백으로 쓴다
function parseMatchesLegacy(html) {
  const start = html.indexOf('class="match_list"');
  if (start < 0) return [];
  const endIdx = html.indexOf('</ul>', start);
  const section = html.slice(start, endIdx > 0 ? endIdx : start + 60000);
  const out = [];
  const blocks = section.split(/<li\b/).slice(1);
  for (const b of blocks) {
    const infoIdx = b.indexOf('match_info');
    if (infoIdx < 0) continue;
    const gameFrag = b.slice(0, infoIdx);
    const infoFrag = b.slice(infoIdx);
    // 대회명: game_name 안의 첫 텍스트
    const ev = stripTags((gameFrag.match(/<span[^>]*>([\s\S]*?)<\/span>/) || [, ''])[1]);
    // 승/패 배지 — 이 페이지 "주인공 선수" 기준의 결과다.
    // 노 컨테스트(무효 경기)는 배지가 아예 없고 본문에 텍스트로만 적혀 있는데, 이벤트마다
    // 표기가 달라서 "No Contest(Missed Weight)"처럼 풀어 쓴 곳도 있고 "N/C"로 줄여 쓴 곳도
    // 있다. 둘 중 하나만 인식하면 그 표기를 쓴 경기가 통째로 조용히 스킵돼(res가 빈 문자열로
    // 남아 아래 최종 push 조건에서 걸러짐) records.json에서 사라지고, 결국 웹사이트 "전적 보기"
    // 팝업에도 그 경기가 안 보이는 버그로 이어진다. 그래서 두 표기를 모두 인식한다.
    const badge = (infoFrag.match(/>\s*(Win|Loss|Draw)\s*</i) || [])[1];
    let res = badge ? badge[0].toUpperCase() : ''; // W / L / D / N
    if (!res && /no\s*contest|\bn\s*\/\s*c\b/i.test(infoFrag)) res = 'N';
    // 양쪽 선수: fighter/<seq> 링크 순서대로 (왼쪽 → 오른쪽)
    const fighters = [];
    const aRe = /<a[^>]*fighter\/(\d+)[^>]*>([\s\S]*?)<\/a>/g;
    let am, lastEnd = infoIdx;
    while ((am = aRe.exec(infoFrag)) !== null && fighters.length < 2) {
      fighters.push([am[1], stripTags(am[2])]);
      lastEnd = am.index + am[0].length;
    }
    if (fighters.length < 2) {
      // 링크가 없는 쪽(비공개/삭제된 선수)은 텍스트로라도 이름을 확보한다
      const lines = stripTags(infoFrag).split(/\s+vs\s+/i);
      if (fighters.length === 0 && lines.length >= 2) {
        const left = lines[0].replace(/^(Win|Loss|Draw)\s*/i, '').trim();
        const right = lines[1].replace(/\s*\d*R?\s*[\d:]*\s*[A-Za-z].*$/, '').trim();
        fighters.push(['', left], ['', right]);
      } else if (fighters.length === 1) continue; // 한쪽만 있으면 신뢰 불가 — 건너뜀
    }
    // 마무리 방법: 마지막 선수 링크 뒤의 텍스트 (예: "2R 3:49 Rear Naked Choke")
    const method = stripTags(infoFrag.slice(lastEnd)).replace(/^vs\s+/i, '').trim();
    if (ev && res && fighters.length === 2) out.push({ ev, res, a: fighters[0], b: fighters[1], m: method });
  }
  return out;
}


// [신버전] 2026-11 이후 공식 선수 페이지: <div class="match_list fr-list"> 안의 <div class="fr-row"> 목록
// 한 행 예) <div class="fr-res W">W</div> ... <div class="fr-o">vs <a href=".../fighter/82685239">아레스</a></div>
//          <a class="fr-game" ...>BLACK COMBAT 17 </a> ... <div class="fr-t2"><b>TKO</b> · 1R 3:02</div>
//          <span class="fr-date">2026-11-21 ...
// 결과(W/L/D/N)는 "이 페이지 주인공 선수" 기준이다. a=주인공, b=상대로 맞춰 저장한다(사이트가 a/b 순서로 주인공을 찾음).
function parseMatchesFr(html, ownerSeq, ownerNick) {
  const start = html.indexOf('class="fr-rows"');
  if (start < 0) return [];
  let end = html.indexOf('class="fr-toggle"', start);
  if (end < 0) end = Math.min(html.length, start + 200000);
  const section = html.slice(start, end);
  const out = [];
  const rows = section.split(/<div class="fr-row(?: [^"]*)?">/).slice(1);
  for (const r of rows) {
    const resCls = (r.match(/class="fr-res\s+([A-Za-z]+)"/) || [])[1] || '';
    const resTxt = stripTags((r.match(/<div class="fr-res[^"]*">([\s\S]*?)<\/div>/) || [, ''])[1]);
    let res = (resCls || resTxt).toUpperCase();
    if (res === 'NC' || res === 'N/C' || /NO\s*CONTEST/.test(res)) res = 'N';
    if (res === 'WIN') res = 'W'; if (res === 'LOSS' || res === 'LOSE') res = 'L'; if (res === 'DRAW') res = 'D';
    if (!['W', 'L', 'D', 'N'].includes(res)) continue;

    const oFrag = (r.match(/<div class="fr-o">([\s\S]*?)<\/div>/) || [, ''])[1];
    const link = oFrag.match(/<a[^>]*fighter\/(\d+)[^>]*>([\s\S]*?)<\/a>/);
    const oppSeq = link ? link[1] : '';
    const oppName = link ? stripTags(link[2]) : stripTags(oFrag).replace(/^vs\s+/i, '').trim();
    if (!oppName) continue;

    let ev = stripTags((r.match(/<a[^>]*class="fr-game[^"]*"[^>]*>([\s\S]*?)<\/a>/) || [, ''])[1]);
    ev = ev.replace(/^BLACK\s*COMBAT\s*/i, '블랙컴뱃 ').trim(); // 옛 데이터 표기("블랙컴뱃 16")에 맞춘다
    if (!ev) continue;

    // 마무리 방법: <div class="fr-t2"><b>TKO</b> · 1R 3:02</div>  →  "1R 3:02 TKO" (옛 형식: "2R 3:49 Rear Naked Choke")
    const t2 = (r.match(/<div class="fr-t2">([\s\S]*?)<\/div>/) || [, ''])[1];
    const bold = stripTags((t2.match(/<b>([\s\S]*?)<\/b>/) || [, ''])[1]);
    const rest = stripTags(t2.replace(/<b>[\s\S]*?<\/b>/, '')).replace(/^[·•\s]+/, '').trim();
    const kind = (r.match(/class="fr-m\s+([A-Za-z]+)"/) || [])[1] || '';
    let how = bold;
    if (kind === 'DEC' || /판정|일치|Decision/i.test(bold)) {
      how = /만장/.test(bold) ? 'Unanimous Decision' : /분할/.test(bold) ? 'Split Decision' : /다수/.test(bold) ? 'Majority Decision' : (/Decision/i.test(bold) ? bold : (bold ? bold + ' Decision' : 'Decision'));
    } else if (kind === 'SUB' && !/[A-Za-z]{4,}/.test(bold)) {
      how = (bold ? bold + ' ' : '') + 'Submission'; // 사이트 집계(rhClassify)가 서브미션으로 인식하도록
    }
    const method = [rest, how].filter(Boolean).join(' ').trim();

    const date = stripTags((r.match(/<span class="fr-date">([\s\S]*?)(?:<a|<\/span>)/) || [, ''])[1]).match(/\d{4}-\d{2}-\d{2}/);
    const rec = { ev, res, a: [ownerSeq, ownerNick], b: [oppSeq, oppName], m: method };
    if (date) rec.d = date[0];
    out.push(rec);
  }
  return out;
}

// 선수 상세 페이지에서 경기 이력 추출 → [{ev, res, a:[seq,name], b:[seq,name], m}]
// 새 마크업을 먼저 시도하고, 0건이면 옛 마크업으로 한 번 더 시도한다.
function parseMatches(html, ownerSeq, ownerNick) {
  const fr = parseMatchesFr(html, ownerSeq, ownerNick);
  return fr.length ? fr : parseMatchesLegacy(html);
}

(async () => {
  try {
    const html = await fetchHtml(RANKING);
    const roster = parseRoster(html);
    console.log(`랭킹에서 선수 ${roster.length}명 발견`);
    if (roster.length < 40) throw new Error('랭킹 파싱 결과가 비정상적입니다 (' + roster.length + '명). 기존 데이터를 유지합니다.');

    // 이전 데이터 (부분 실패 시 이어받기)
    let prev = { nicks: {}, reals: {}, records: {} };
    try { prev = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) { }

    const nicks = { ...(prev.nicks || {}) };
    const reals = { ...(prev.reals || {}) };
    const records = { ...(prev.records || {}) };
    const sherdog = { ...(prev.sherdog || {}) }; // seq → 셔독(전체 전적 사이트) 프로필 링크
    roster.forEach(f => { nicks[f.seq] = f.nick; reals[f.seq] = f.real; });

    let ok = 0, fail = 0;
    let emptyKept = 0; // 이전엔 경기 기록이 있었는데 이번엔 0건으로 파싱된 선수 (사이트 구조 변경 의심)
    const nextRecords = { ...records };
    for (const f of roster) {
      try {
        const page = await fetchHtml(BASE + '/fighter/' + f.seq);
        const matches = parseMatches(page, f.seq, f.nick);
        const before = (records[f.seq] || []).length;
        if (matches.length === 0 && before > 0) {
          // 빈 결과로 기존 기록을 덮어쓰지 않는다 (공식 페이지 구조가 바뀌면 파서가 0건을 반환함)
          emptyKept++;
          console.error(`  경고: ${f.nick} (${f.seq}) 경기 0건 파싱 - 기존 ${before}건 유지`);
        } else {
          nextRecords[f.seq] = matches;
        }
        // 상세 페이지의 "CERTIFIED BY SHERDOG" 링크 (없는 선수도 있으므로 있을 때만 저장)
        // 셔독은 www.sherdog.com 뿐 아니라 migration.sherdog.com 같은 다른 서브도메인으로도
        // 링크가 걸리는 경우가 있어(예: 플라밍고/박정민), 서브도메인을 가리지 않고 넓게 잡는다.
        const sd = (page.match(/href="(https?:\/\/(?:[\w-]+\.)?sherdog\.com\/fighter\/[^"]+)"/i) || [])[1];
        if (sd) sherdog[f.seq] = sd;
        ok++;
      } catch (e) {
        fail++;
        console.error(`  실패: ${f.nick} (${f.seq}) - ${e.message}`);
      }
      await sleep(250); // 공식 서버에 부담 주지 않도록 간격을 둔다
    }
    console.log(`전적 수집 완료: 성공 ${ok}명 · 실패 ${fail}명 · 셔독 링크 ${Object.keys(sherdog).length}명`);
    if (ok < 30) throw new Error('수집 성공 수가 너무 적습니다 (' + ok + '명). 기존 데이터를 유지합니다.');
    // 기존에 기록이 있던 선수 다수가 갑자기 0건이면 파서/사이트 구조 문제 → 파일을 쓰지 않고 실패 처리(알림 메일)
    if (emptyKept >= 5) throw new Error('기존 기록이 있던 선수 ' + emptyKept + '명이 0건으로 파싱됨 - 공식 페이지 구조 변경 의심. 기존 데이터를 유지합니다.');

    fs.writeFileSync(OUT, JSON.stringify({ updated_at: new Date().toISOString(), nicks, reals, records: nextRecords, sherdog }, null, 1));
    console.log('records.json 갱신 완료');
  } catch (e) {
    console.error('갱신 실패:', e.message);
    process.exit(1);
  }
})();
