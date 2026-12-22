// 블랙컴뱃 공식 유튜브 전체 영상 목록 내보내기 (분석용, 1회성)
// 유튜브 Data API로 업로드 목록 전체 + 영상별 통계를 받고,
// Supabase에서 경기 일정(공개 RPC)을 받아 ytexport.json 하나로 저장한다.
const fs = require('fs');
const KEY = process.env.YOUTUBE_API_KEY || 'AIzaSyBfFV0GO3ndECt8N7xBmKDsp_JOchzLi-Y';
const REF = process.env.YT_REFERER || 'https://xn--9r3b3ij2w.com/';
const SB = process.env.SUPABASE_URL || 'https://dbtzakbmyfmqudjiycoj.supabase.co', SBK = process.env.SUPABASE_ANON_KEY;
const HANDLE = 'blackcombat';
const api = async (path, params) => {
  const u = new URL('https://www.googleapis.com/youtube/v3/' + path);
  Object.entries({ ...params, key: KEY }).forEach(([k, v]) => u.searchParams.set(k, v));
  const r = await fetch(u, { headers: { Referer: REF, 'User-Agent': 'Mozilla/5.0 (compatible; blbungi-export)' } }); if (!r.ok) throw new Error(path + ' ' + r.status + ' ' + await r.text());
  return r.json();
};
(async () => {
  const ch = await api('channels', { part: 'contentDetails,statistics,snippet', forHandle: HANDLE });
  const c = ch.items[0]; const uploads = c.contentDetails.relatedPlaylists.uploads;
  const ids = []; let page = '';
  do {
    const p = await api('playlistItems', { part: 'contentDetails', playlistId: uploads, maxResults: 50, ...(page ? { pageToken: page } : {}) });
    p.items.forEach(i => ids.push(i.contentDetails.videoId)); page = p.nextPageToken || '';
  } while (page);
  const videos = [];
  for (let i = 0; i < ids.length; i += 50) {
    const v = await api('videos', { part: 'snippet,statistics,contentDetails', id: ids.slice(i, i + 50).join(',') });
    v.items.forEach(x => videos.push({
      id: x.id, title: x.snippet.title, published_at: x.snippet.publishedAt,
      duration: x.contentDetails.duration,
      views: +(x.statistics.viewCount || 0), likes: +(x.statistics.likeCount || 0), comments: +(x.statistics.commentCount || 0),
      live: x.snippet.liveBroadcastContent,
    }));
  }
  let events = null;
  try {
    const r = await fetch(`${SB}/rest/v1/rpc/yt_get_events_in_range`, {
      method: 'POST', headers: { apikey: SBK, Authorization: 'Bearer ' + SBK, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_from: '2019-01-01', p_to: '2027-12-31' }),
    });
    events = await r.json();
  } catch (e) { events = { error: String(e) }; }
  fs.writeFileSync('ytexport.json', JSON.stringify({
    exported_at: new Date().toISOString(),
    channel: { id: c.id, title: c.snippet.title, ...c.statistics },
    videos, events,
  }));
  console.log('videos', videos.length);
})().catch(e => { console.error(e); process.exit(1); });
// refresh 2026-12-23
