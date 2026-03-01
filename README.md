# Timeout_bot

유저가 채팅을 치면 **10% 확률로 해당 유저를 10분 타임아웃** 시키는 Discord 봇입니다. (Node.js + discord.js)

## 준비물

- Node.js 18+ 설치
- Discord 봇 토큰
- 봇이 서버에서 **Timeout(Moderate Members)** 권한을 가져야 합니다
  - 봇의 역할(Role)이 타임아웃 시킬 대상 역할보다 위에 있어야 합니다

## 설치/실행

```bash
npm i
```

`.env.example`을 `.env`로 복사한 뒤, 토큰을 넣습니다.

```bash
npm start
```

직접 실행하려면 아래처럼 해도 됩니다.

```bash
node index.js
```

## 문제 해결

- `Missing DISCORD_TOKEN...`가 나오면, 프로젝트 루트에 `.env` 파일이 없는 경우가 대부분입니다.
  - Windows(PowerShell): `Copy-Item .env.example .env`
  - `.env` 파일 안에 `DISCORD_TOKEN=봇토큰` 형태로 넣어주세요. (따옴표 없이)
  - 메모장으로 만들었다면 파일명이 `.env.txt`가 되지 않게 확장자도 확인하세요.

## 설정 변경

- 확률/시간은 `src/index.js`의 `TIMEOUT_PROBABILITY`, `TIMEOUT_MS`를 수정하면 됩니다.
