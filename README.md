# Timeout_bot

유저가 채팅을 치면 설정된 확률로 해당 유저를 타임아웃 시키는 Discord 봇입니다. (Node.js + discord.js)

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
- pity 시스템은 `src/index.js`의 `PITY_START_ATTEMPT`, `PITY_GUARANTEE_ATTEMPT`로 조정할 수 있습니다.
- 유저별 pity 기록은 로컬 파일 `data/pity-state.json`에 저장되며, 봇을 껐다 켜도 유지됩니다.

## 슬래시 명령어

- `/to user:<유저> time:<시간>`으로 강제 타임아웃을 걸 수 있습니다.
- 이 명령어는 서버장만 사용할 수 있고, 실행 결과는 명령어를 입력한 사람에게만 보입니다.
- 시간 예시: `10m`, `30분`, `1h`, `2시간`
- 명령어는 봇이 들어가 있는 서버에서 자동 등록됩니다. 봇을 재시작한 뒤 잠시 기다리면 보입니다.
