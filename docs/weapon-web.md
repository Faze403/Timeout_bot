# 서버 무기고 운영

기존 Cloudflare Worker `timeout-coin-market`와 D1 데이터베이스를 재사용하며 공개 주소도 유지합니다.

2026년 11월 19일 무기 강화 종료 후에는 마지막 무기 기록과 포인트 환불 안내를 표시합니다. 봇이 정산 후 시작하면 최종 스냅샷을 `closed` 상태로 전송합니다. 아래 동기화 및 강화·판매 규칙은 운영 당시 사양입니다.

- 웹: <https://timeout-coin-market.timeout-bot.workers.dev>
- `GET /api/weapons`: 서버 이름과 구성원 이름·무기 단계·강화 시도 횟수. 실제 Discord ID 대신 해시 키 사용.
- `POST /api/publish`: 봇만 공유 비밀키로 인증해 갱신.
- `/api/market`: 제거됨. 기존 코인 DTO는 무기 데이터로 표시하지 않음.

## 로컬 미리보기

```powershell
npm run preview:weapons
```

`http://127.0.0.1:4173`에서 예시 무기 목록을 표시합니다. `?preview=closed`, `?preview=empty`, `?preview=error`로 오프라인·대기·오류 화면을 확인합니다. 실제 저장 파일과 Discord 계정에는 접근하지 않습니다.

## 설정과 배포

Node.js 22 이상에서 기존 계정으로 `npx wrangler@4.151.1 login`을 실행합니다. `cloudflare/wrangler.example.toml`을 `cloudflare/wrangler.toml`로 복사하고 기존 D1 ID를 지정하세요. 설정 파일은 Git에서 제외됩니다. 기존 데이터베이스는 초기화하지 않습니다. 새 환경에서만 `schema.sql`의 테이블을 준비합니다.

봇의 `.env`에는 다음 두 항목이 필요합니다. 기존 Discord 토큰은 유지합니다.

```dotenv
MARKET_PUBLISH_URL=https://timeout-coin-market.timeout-bot.workers.dev/api/publish
MARKET_PUBLISH_SECRET=32자_이상의_공유_비밀키
```

변수 이름은 기존 배포와의 호환성을 위해 유지합니다. Worker에도 같은 `MARKET_PUBLISH_SECRET`을 `npx wrangler@4.151.1 secret put MARKET_PUBLISH_SECRET --config cloudflare/wrangler.toml`로 설정합니다. 비밀키를 웹 소스·Git·로그에 남기지 마세요.

```powershell
# 테스트 후 기존 웹 배포. 봇은 별도 재시작.
npm run deploy:web
# 테스트와 업로드 없는 빌드 검사
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-web.ps1 -DryRun
# 저장 데이터 백업과 봇 재시작
npm run restart:bot
```

`deploy-web.vbs`, `restart-hidden.vbs`를 더블클릭해도 됩니다. 재시작은 이 프로젝트의 봇만 종료하며 `data/backups/restart-*`에 두 저장 파일을 보관합니다. 운영 로그는 `data/ops/`, 봇 로그는 `data/bot-restart-*`에 있습니다. 재시작 알림은 프로세스가 살아 있음을 뜻하므로 Discord 로그인과 웹 전송도 로그·공개 화면에서 확인합니다.

## 동기화

봇이 시작되면 모든 서버의 현재 인간 구성원을 Discord REST API로 페이지 조회합니다. 캐시에 있는 일부 멤버로 전체 목록을 대신하지 않습니다. 명령을 사용한 적이 없어도 기본 0강으로 표시합니다. **Server Members Intent**가 필요하며 조회 실패 시 불완전한 목록을 게시하지 않고 다음 동기화 때 재시도합니다.

서버 닉네임이 같은 구성원은 `닉네임 (@사용자이름)`으로 구분합니다. 프로필 이미지나 실제 Discord ID는 전송하지 않습니다.

전체 명단은 최대 1분 캐시하며, 저장한 강화 결과는 즉시 전송을 요청합니다. 전송 중 추가 변경은 이어서 전송합니다. 통신 실패가 저장된 강화를 취소하지 않으며 1분마다 재시도합니다. 정상 종료 시 마지막 현황에 오프라인 신호를 보내고, 비정상 종료는 3분 신호 만료로 판단합니다. 웹은 마지막 기록을 유지하고 보이는 탭에서만 1분마다 조회합니다. 시간은 KST입니다.

공개 스냅샷은 100개 서버·총 10,000명·2MB까지이며, 한도를 넘거나 전체 명단 조회가 실패하면 전송을 중단하고 로그에 재시도를 안내합니다. D1의 기존 `market_state` 한 행을 덮어쓰므로 클라우드 기록이 계속 늘어나지 않습니다. 기존 저장된 시즌 1 시세는 첫 무기 스냅샷으로 교체되며, 로컬 원본 코인 기록은 보존됩니다.

기존 소스의 `schemaVersion: 1` 전송은 거부됩니다. 봇과 웹을 같은 시즌 2 코드로 운영하세요. 초기화·보안 설정 변경 없이 Worker와 자산만 배포합니다.

## 강화·판매 표시

웹은 강화·판매 이후의 실제 무기 단계를 다음 동기화에 반영합니다. 판매는 Discord의 `/무기판매`에서 가격과 초기화를 확인한 뒤 진행하며, 웹에서는 조회만 가능합니다. 모든 강화 단계에서 실패해도 현재 강화 단계를 유지합니다. 16강 도전부터는 타임아웃 횟수 1~5회도 사용하며, 포인트·타임아웃 비용은 성공·실패 모두 소모합니다.

## 검증

```powershell
node --test test/weapon-game.test.js test/weapon-sale.test.js test/weapon-web.test.js test/weapon-page.test.js
```

실제 SQLite를 사용한 인증·순서 제어·생존 신호 만료·기존 코인 데이터 전환, 전체 멤버 페이지 조회·개인 지갑 비공개·전송 재시도, 웹 검색·서버 선택·필터·페이지·오류·숨겨진 탭의 조회 중단을 확인합니다.

## 2026-10-29 배포 확인

Worker 버전 `f9afa6fa-96fc-403b-bc36-46d2ec8a71dd`에 무기고와 실패 시 0강·무기판매 안내를 배포했습니다. 봇도 저장 데이터 백업 후 재시작했고, Discord에 `/강화`, `/강화확률`, `/무기판매`, `/내프로필`을 포함한 명령 16개가 등록된 것을 확인했습니다. 기존 도박·코인·내타임아웃 명령은 제거되었습니다.

공개 API의 온라인 상태와 현역 구성원 11명, 공개 HTML과 로컬 파일의 일치, 재시작 직후 포인트·타임아웃 저장 파일과 백업의 일치를 확인했습니다. 전체 테스트 206개가 통과했고 최종 공개 응답 처리 변경 후 강화·판매 테스트 13개도 통과했습니다. 실제 Discord 구성원의 무기를 테스트로 강화·판매하지 않았습니다. 최종 재시작 백업은 `data/backups/restart-20261029-130324-322/`에 있습니다.

## 2026-11-05 강화 실패 규칙 변경

모든 강화 단계에서 실패해도 현재 단계를 유지하도록 변경했습니다. 실패 비용은 누적 사용 포인트에 계속 합산되며, 포인트·타임아웃 비용과 판매 후 0강 초기화는 기존 규칙을 따릅니다. 전체 테스트 235개가 통과했습니다.

봇을 백업 후 재시작하고 Discord 재연결을 확인했습니다. 재시작 백업은 `data/backups/restart-20261105-123748-319/`이며, 직후 포인트·타임아웃 저장 파일이 백업과 일치했습니다. 웹 안내도 Worker 버전 `9b034558-d7f2-43b3-a760-f4f8ea417a78`에 배포하고 공개 HTML이 로컬 파일과 일치하며 무기 API가 정상 응답하는 것을 확인했습니다.
