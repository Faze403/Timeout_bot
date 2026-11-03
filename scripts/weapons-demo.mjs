export function demoWeapons(mode = 'open', now = Date.now()) {
  if (mode === 'empty') return { snapshot: null, status: 'waiting', lastSeenAt: null, serverTime: now };
  const names = ['앵무새', '두콩', '햄스터', '뭉뭉', '민트초코', '달빛', '새벽', '고양이', '느긋한 모험가', '바람', '도토리', '수박'];
  const members = Array.from({ length: 34 }, (_, i) => ({ key: (i + 1).toString(16).padStart(16, '0'),
    name: names[i % names.length] + (i >= names.length ? ` ${i + 1}` : ''), level: Math.max(0, 20 - i), attempts: Math.max(0, 20 - i) * 3 }));
  return { snapshot: { schemaVersion: 2, updatedAt: now - 30_000, weaponName: '앵무새의 검', guilds: [
    { key: 'aaaaaaaaaaaaaaaa', name: '앵무새의 놀이터 · 예시 서버', members },
    { key: 'bbbbbbbbbbbbbbbb', name: '두 번째 예시 서버', members: [{ key: 'cccccccccccccccc', name: '새로운 모험가', level: 0, attempts: 0 }] },
  ] }, status: mode === 'closed' ? 'closed' : 'open', lastSeenAt: mode === 'closed' ? now - 600_000 : now, serverTime: now };
}
