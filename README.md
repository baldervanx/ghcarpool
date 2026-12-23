# ghcarpool

Bildelnings-app för småskaliga bilpoolar. Låter användare boka bilar, logga resor och se historik.

## Arkitektur

```
packages/
  frontend/   React 18 + Vite + Redux Toolkit + TailwindCSS + shadcn/ui
  backend/    Node 26 + Express + TypeScript + Prisma ORM
```

- **Auth**: Session-baserad inloggning med e-post + lösenord (Passport.js), optionell Google OAuth och optionell OIDC (t.ex. Authelia). Leverantörer styrs av runtime-env; ingen extern autentiseringstjänst krävs för lokal inloggning.
- **Databas**: PostgreSQL 17 + Prisma. Alla skrivningar går via backend. Sessioner lagras i databasen.
- **Realtid**: SSE (Server-Sent Events). Backend broadcastar `add/update/remove`-events när data förändras.
- **Deployment**: Två produktionsservicar i Docker Compose: `app` (Express + byggd React-app) och `db` (PostgreSQL). TLS/reverse proxy och Authelia hanteras i ett externt infra-repository; inga sådana konfigurationer finns här.

---

## Bokningsvarningar och loggning

På startsidan och vid loggning varnar appen om bilens närmast föregående
avslutade bokning är ologgad och du inte ingår bland dess användare.
Kontrollen fungerar även mellan olika datum. En redan loggad föregående
bokning hoppas inte över för att leta efter äldre ologgade bokningar.
Detsamma gäller en egen föregående bokning: den ger ingen föregående-varning,
men den separata påminnelsen om egna missade loggningar finns kvar.
Startsidan utgår från dina ologgade bokningar idag och använder sitt befintliga
14-dagarsfönster för historiken.

När du loggar en bokning utan att själv ingå bland dess användare visas
”Notera: Du loggar bokning åt &lt;namn&gt;”. Bekräfta rätt användare och resa med
kryssrutan i varningen innan du sparar; ingen extra ägarbekräftelse visas.
Bekräftelsen återställs när du byter bokning, bil eller användare, ändrar
bokningskopplingen eller växlar redigeringsläge.
Bekräftelser för avvikande eller ovanligt lång körsträcka finns kvar.

Vid ny loggning föreslås den första ologgade bokningen efter bilens senaste
loggade bokning inom de senaste 14 dagarna. Om ingen bokning är loggad under
perioden föreslås den äldsta. En bokning som ännu inte börjat föreslås inte.
En manuellt vald bokning som inte är det kronologiska förslaget markeras med
en varning. Loggning stoppas om nödvändig seriemetadata saknas.

Den senaste loggningen kan raderas av den som registrerat den eller av en
administratör. Servern kontrollerar att den fortfarande är den senaste och
frigör dess bokningskopplingar atomiskt.

---

## Kom igång — Docker (rekommenderas)

### 1. Förutsättningar

- Docker >= 24 och Docker Compose v2 (eller Podman + podman-compose)
- Inget externt konto krävs

### 2. Konfigurera miljövariabler

```bash
cp .env.example .env
```

Öppna `.env` och fyll i:

| Variabel | Beskrivning |
|---|---|
| `POSTGRES_PASSWORD` | Välj ett starkt URL-säkert lösenord, t.ex. `openssl rand -hex 32` |
| `SESSION_SECRET` | Generera: `openssl rand -hex 32` |
| `FRONTEND_URL` | Publik HTTP(S)-origin utan sökväg, query eller fragment; obligatorisk i produktion |
| `APP_PORT` | Publicerad HTTP-port (default `3001`), bunden till `APP_BIND_ADDRESS` (default `127.0.0.1`) |
| `TRUST_PROXY` | Default `false`; välj betrodd proxy-IP/CIDR för HTTPS bakom proxy |
| `COOKIE_SECURE` | `true` för publik HTTPS, `false` endast för HTTP |
| `RUN_MIGRATIONS` | Default `false`; migrationer är en separat deploy-åtgärd |

Google OAuth är **frivilligt** — lämna `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` tomma för att hoppa över det.
OIDC är också frivilligt: lämna dess fyra kärnvärden tomma i `.env.example` för
att behålla lokal/Google-inloggning utan OIDC. Se OIDC-policyn nedan innan det aktiveras.

### 3. Bygg, migrera och starta

```bash
docker compose build app
docker compose up -d db
# Vänta tills db är healthy innan migrationskommandot körs:
docker compose ps db
docker compose run --rm --no-deps app ./node_modules/.bin/prisma migrate deploy
docker compose up -d app
```

Med HTTP-värdena i `.env.example` är appen tillgänglig på http://localhost:3001.
Appen kör som användaren `node`, med HTTP på port `3001` inuti containern.
Frontend byggs med `VITE_API_URL=/api/v1`; frontend och API använder samma publika origin.
Express serverar statiska filer efter API-routes och erbjuder SPA-fallback endast för
GET/HEAD-navigation som accepterar HTML. `/api`, `/health`, saknade assets och andra
filnamn returnerar aldrig SPA:n. HTML och `version.json` serveras med `no-store`;
Vite-assets cachas immutable. Varje bygge får ett nytt versions-ID. Startsidan
kontrollerar efter en uppdatering och erbjuder en manuell omladdning.
Saknad frontend-build stoppar produktionsstarten med ett tydligt fel.

**Migrationer:** Vanliga starter och omstarter ändrar inte schema. Kör ovanstående
`migrate deploy` en gång per release innan ny app får trafik. `RUN_MIGRATIONS=true`
är en explicit opt-in till migrationer före varje start; migrationsfel stoppar då
starten med felkod. Inget läge kör seed, reset eller `migrate dev`. Vid separat
migrationskörning måste deploy-processen stoppa releasen om kommandot misslyckas.
App-imaget behåller backendens låsta verktygsberoenden för Prisma CLI och operatörsskript.
Backup, återställning och rollback hanteras i infra-repositoryt.

### 4. Skapa första användaren

Första gången behöver du sätta ett lösenord på en befintlig databasanvändare (eller använda seed-scriptet nedan som skapar exempelanvändare med lösenord):

```bash
docker compose exec app node dist/scripts/set-password.js user@example.com nyttlösenord
```

### 5. Seed-data (valfritt)

Fyll databasen med testdata (bilar, destinationer, inställningar, exempelanvändare och bokningar):

```bash
docker compose exec app node dist/scripts/seed.js
```

### 6. Stoppa

```bash
docker compose down          # Behåller data i pgdata-volymen
```

### Operatörsskript för engångsimport

`./scripts/run-db-scripts.sh migrate` använder verktygen som paketeras i app-imaget
för engångsimport från Firestore. Helpern hittar den körande `app`-servicen via
Compose-labels; använd `COMPOSE_PROJECT_NAME` för rätt projekt eller `CONTAINER_NAME`
för en uttryckligen vald container utan sådana labels. Kontrollera alltid målmiljön.
Lägg credentials i `packages/backend/serviceAccount.json` eller ange
`SERVICE_ACCOUNT_LOCAL`; filen ska aldrig committas och är exkluderad från Docker-build.
Helpern kopierar den till en temporär fil i containern och tar bort kopian vid avslut.
Spara backup enligt infra-repositoryts rutiner före import. Helperns `reset` raderar
data och är aldrig en del av normal release eller startup.

### Experimentell Firebase-synkning

En **experimentell import av bokningar, serier och resor** kan verifieras i isolerad miljö. Sätt
`NODE_ENV=development`, `FIREBASE_SYNC=emulator`,
`FIREBASE_SYNC_PROJECT_ID=demo-carpool` och
`FIRESTORE_EMULATOR_HOST=127.0.0.1:8080`. Starta emulatorn separat med samma
projekt-ID. Synkningen är avstängd som standard. Emulatorläget avvisar
produktionsmiljö, andra projekt-ID:n än `demo-...` och icke-lokala emulatoradresser.
`DATABASE_URL` måste peka på en lokal
PostgreSQL-databas med `_test_` i namnet. Använd en separat testdatabas, kör
projektets Prisma-migrationer på den och skapa först motsvarande användare,
bilar och eventuella destinationer med samma ID som i emulatorn. Kör bara en
backendinstans mot testdatabasen; ett databaslås förhindrar en andra lyssnare.

Första importen hämtar bokningar från det senaste året och framåt, resor med
Firestore-tidsstämpel från samma lokala datum och serier som slutar inom eller
efter perioden. När alla tre samlingarna har importerats sparas en markering
per Firebase-projekt i PostgreSQL och lyssnarna växlar till de senaste 30
dagarna och framåt. Vid omstart och när applikationen öppnar en misslyckad
lyssnare på nytt används detta senare intervall. Den första växlingen läser de
senaste 30 dagarna en extra gång. Om den första importen avbryts innan alla
samlingar är klara kan den behöva upprepas.

Det finns ingen schemalagd daglig omläsning. En vanlig ändring bearbetar hela
den aktuella snapshoten lokalt, men innebär inte att alla dokument läses om
från Firestore. Datumgränsen följer tidszonen som var inställd när synkningen
startades; en ändring av tidszonen kräver omstart. Lyssnarens frågegräns är
fast medan den är ansluten och beräknas på nytt vid återanslutning.
Firestore-biblioteket kan dock själv återansluta vid tillfälliga avbrott utan
att meddela applikationen. Då behålls den ursprungliga frågegränsen, som kan
vara äldre än 30 dagar, och en återläsning av mer data kan inte uteslutas.
För att gränsen inte ska bli kvar på samma datum öppnas lyssnarna planerat på
nytt var 30:e dag. Då läses de senaste 30 dagarna och framtiden om, inte hela
den ursprungliga ettårsperioden.

Äldre data antas vara låst. Om synkningen är avstängd längre än 30 dagar kan
ändringar som gjordes under avbrottet hinna hamna utanför återhämtningsfönstret.
Att ta bort projektets importmarkering utlöser en ny ettårsimport och ska bara
göras avsiktligt efter noggrann kontroll av datat och konsekvenserna.

Firestore exkluderar dokument som saknar frågans datumfält eller har en annan
datatyp. Bokningsdatum och seriens slutdatum måste vara ISO-datumsträngar;
resans `timestamp` måste vara en Firestore-tidsstämpel. Dokument som inte kan
matcha frågan kan därför inte upptäckas av synkningen. Om ett redan importerat
dokument får ett felaktigt frågefält kan det uppfattas som borttaget ur
intervallet. Under återhämtning får
en bokning behålla kopplingar till äldre, tidigare importerade resor och serier.
En historisk boknings seriekoppling kan annars tas bort i läskopian om serien
saknas; motsvarande aktuella eller framtida bokningar stoppas. Reselänkar som
inte kan bekräftas stoppar importen. Tidigare importerade poster utanför
perioden lämnas orörda, inte tolkade som raderade.

Importen uppdaterar poster och deltagare i transaktioner och tar bort
tidigare importerade dokument inom perioden som saknas i frågeresultatet.
Rader som inte tillhör importen övertas eller raderas inte. En resa som fortfarande refereras av en
bokning tas inte bort förrän bokningsändringen har importerats. Seriemetadata
som inte längre matchar frågan markeras och behålls; frågeresultatet kan inte
visa om källdokumentet raderats eller hamnat utanför perioden. Saknade
referenser och motstridiga ID:n ger loggade fel och omförsök, inte partiell
import. Skrivningar till bokningar, resor och administration spärras i detta läge.

Historiska krockar mellan datum/bil-dokument med en bokning vardera kan lösas
genom att välja dokumentet med senaste skapandetid. Denna tid behöver inte vara
bokningens egen skapandetid. Saknade seriekopplingar tas endast bort från
läskopian för historiska bokningar efter att källsnapshoten bekräftat att serien
inte finns inom perioden. Fritextdestinationer bevaras. Dagens och framtida
bokningar omfattas inte av dessa historiska undantag; olösta identitets- och
seriekonflikter stoppar importen.

Ogiltiga serier med passerade datum som omfattas av frågan
karantänmärks i loggen och ändras inte i Firebase. Tidigare importerade versioner
behålls men får inte användas av nya bokningar som refererar till felaktiga
källdokument. Historiska bokningar kan tappa kopplingen till en ogiltig serie;
felaktiga reselänkar avvisas. Vid korrigering i källan importeras dokumenten igen.

Detta är ännu **inte en fullständig beta-synkning**. Andra olösta konflikter kan
stoppa aktuella uppdateringar, och synkhälsa och återhämtning med produktionsdata
är ännu inte verifierade.

Ett uttryckligt läsläge för riktigt Firebase finns. Befintliga PostgreSQL-poster
utan synkmappning får inte övertas automatiskt. För den första serverimporten
finns ett separat engångskommando som rensar bokningar, resor och serier men
bevarar kataloger och inloggning. Kör det endast mot en avsiktligt vald databas
med alla äldre backendinstanser stoppade; se underhållsordningen i ghserver.
Serverns kataloger måste kontrolleras och övervakning för synkhälsa återstår.
Läget kräver `NODE_ENV=production`, `FIREBASE_SYNC=live`,
`FIREBASE_SYNC_PROJECT_ID` och samma värde i `FIREBASE_SYNC_APPROVED_PROJECT_ID`.
Ange även databasens namn, värd och port från `DATABASE_URL` uttryckligen i
`FIREBASE_SYNC_APPROVED_DATABASE`, `FIREBASE_SYNC_APPROVED_DATABASE_HOST` och
`FIREBASE_SYNC_APPROVED_DATABASE_PORT`. `GOOGLE_APPLICATION_CREDENTIALS` ska
vara en absolut sökväg till en skyddad servicekontofil för samma projekt.
Emulatorinställningar och motstridiga projekt-ID:n avvisas.

Synken skriver inte till Firebase. Rättigheterna på tjänstekontot kontrolleras
däremot inte av appen; ett konto med breda rättigheter kan användas av annan
kod eller den som får tillgång till nyckeln. Läsbegränsade rättigheter är
säkrare. PostgreSQL uppdateras av synkningen och lokala skrivningar av
bokningar, resor och administration spärras i detta läge.

`FIREBASE_READ_ONLY=true` behåller serverns skrivspärr för bokningar, resor
och administration även när `FIREBASE_SYNC=off`. Det gör inte de befintliga
uppgifterna aktuella: när lyssnaren stoppas kan läskopian bli inaktuell.
Appen visar en skrivskyddsvarning i detta läge. Den ordinarie skrivkoden för
PostgreSQL finns kvar, men skrivningar från nya appen till Firebase är ännu
inte implementerade.

Lyssnarstarter, slutförda importer, importfel och rapporterade lyssnarfel
loggas med samling och felkod; kända importfel innehåller även dokument-ID.
Fördröjning kan följas med `traceId` i loggarna: mottagningstid, kötid,
importtid samt bokningsimportens förberedelse, databastransaktion och
SSE-utskick mäts. För upp till tio skapade eller ändrade dokument per
snapshot loggas även Firestores `updateTime`; den anger inte raderingstid
eller när användaren klickade. `totalMs` omfattar även väntan och tidigare
misslyckade försök; `importMs` avser det senaste försöket. Loggen för SSE-utskick visar serverns arbete,
inte att klienten tagit emot meddelandet.

Öppna appen med `?debugBookingSync=1` (eller lägg till
`&debugBookingSync=1` om URL:en redan har parametrar) och visa webbläsarens
debugmeddelanden för att se mottagningstid och, för synkhändelser, `traceId`.
Inga bokningsuppgifter loggas där. Jämförelse mellan klient och server kräver
synkroniserade klockor. Oförändrade bokningsföräldrar skickas inte på nytt vid
varje Firebase-snapshot, men hela snapshoten valideras och stäms fortfarande
av mot databasen. Serier och resor hanteras som tidigare.

För okända importfel loggas feltyp och, när den kan identifieras, kodposition,
men inte felmeddelandets innehåll. Omförsök ökar från fem sekunder till högst
fem minuter. Firestore-biblioteket hanterar vissa tillfälliga anslutningsfel
internt utan att rapportera dem till appen, så frånvaro av fel i loggen
garanterar inte att synkningen är aktuell.

På GHServer använder containern systemd-journalen, till exempel
`journalctl --user -u ghcarpool.service --since "1 day ago" --no-pager`.
Journalen är beständig över omstarter men roteras och ger ingen garanti för hur
länge enskilda fel sparas.

För det automatiska integrationstestet, starta en separat Firestore-emulator
för `demo-carpool` på `127.0.0.1:18573` och använd en migrerad, tom testdatabas
vars namn börjar med `ghcarpool_fbsync_test_`. Kör från `packages/backend` med
den testdatabasens `DATABASE_URL`:

```bash
FIRESTORE_EMULATOR_HOST=127.0.0.1:18573 FIREBASE_SYNC_EMULATOR_INTEGRATION=true \
  pnpm exec jest --config jest.config.ts --runInBand src/__tests__/firebase-emulator.integration.test.ts
```

### HTTPS bakom extern reverse proxy

Exakt appkonfiguration för en proxy på samma värddator:

```dotenv
APP_BIND_ADDRESS=127.0.0.1
APP_PORT=3001
FRONTEND_URL=https://carpool.example
TRUST_PROXY=loopback
COOKIE_SECURE=true
RUN_MIGRATIONS=false
```

Byt exempel-origin till er riktiga publika origin. TLS termineras i den externa
proxyn, som ansluter med HTTP till `127.0.0.1:3001`. Inga certifikat monteras i appen.
`TRUST_PROXY` avser källadressen **som Express faktiskt ser**; Docker-NAT kan göra
att en värdproxy syns som en bridge-gateway i stället för loopback. Använd då den
specifika betrodda IP-adressen/CIDR:n, inte `loopback`.

För en containerproxy: anslut `app` till ett privat, externt delat nät via en
infra-ägd Compose-override, ta bort host-publiceringen och använd `app:3001`.
Sätt `TRUST_PROXY` till proxyns IP eller dedikerade nät-CIDR. Publicera inte
appporten eller PostgreSQL mot internet. Compose publicerar ingen DB-port.

`TRUST_PROXY` accepterar `false`/`0`, ett positivt heltal (hop count), IP/CIDR-listor
separerade med kommatecken eller Express-namnen `loopback`, `linklocal`, `uniquelocal`.
`true`, felaktiga CIDR och andra ogiltiga värden stoppar startup.
`TRUST_PROXY=1` är bara säkert om varje möjlig väg går via exakt en betrodd proxy
och direktåtkomst till appporten är spärrad. Breda privata CIDR/nät måste vara
dedikerade till betrodda proxies. Proxyn ska rensa klientens forwarding-headers
och sätta korrekt `Host`, `X-Forwarded-Proto` och `X-Forwarded-For`.
Appen litar inte på identitetsheaders. Befintliga auth-routes behålls.

Produktion skickar inga CORS-headers: browsern använder same-origin frontend/API.
Utveckling behåller credentialed CORS för `FRONTEND_URL` (default lokal Vite
`http://localhost:5173`) och Vites befintliga `/api`-proxy.
HTTPS-origin i produktion kräver `COOKIE_SECURE=true`; felaktiga origins och
icke-boolska cookie-värden stoppar startup. Sessionscookien är HttpOnly och SameSite=Lax.

**SSE:** Proxyn måste skicka `/api/v1/bookings/stream` och `/api/v1/trips/stream`
utan buffring eller cache, spola event direkt och tillåta långlivade anslutningar.
Använd HTTP/1.1 eller motsvarande streamingstöd till appen och en lästimeout med
god marginal över appens heartbeat på 25 sekunder (t.ex. 3600 sekunder).
Bevara session-cookie, query-parametrar och forwarding-headers. Kontrollera med
en inloggad session att `Content-Type: text/event-stream` och upprepade heartbeats
når browsern och att ändringar ger event direkt. Initialdata hämtas via REST;
stream-routes skickar inte ett init-event. Ett lyckat `/health` verifierar inte proxy/SSE eller DB.
Ingen Caddy- eller Authelia-konfiguration ska läggas i detta repository.

---

## Lokal utveckling (utan Docker)

### Förutsättningar

- Node.js 24 eller 26 (produktionsimaget använder 26)
- pnpm >= 9  (`npm install -g pnpm`)
- PostgreSQL 17 (se nedan)

### Starta PostgreSQL

Enklast via Docker:

```bash
docker run -d \
  --name ghcarpool-pg \
  -e POSTGRES_USER=ghcarpool \
  -e POSTGRES_PASSWORD=dev_secret \
  -e POSTGRES_DB=ghcarpool_dev \
  -p 5432:5432 \
  postgres:17-alpine
```

### Installera beroenden

```bash
pnpm install
```

### Konfigurera backend

Kopiera dev-filen direkt (kräver ingen ändring för lokal standardinstallation):

```bash
cp .env.dev packages/backend/.env
```

Om du vill anpassa (annan DB-URL, port osv.) redigerar du `packages/backend/.env`.

### Kör migrationer

```bash
cd packages/backend
pnpm exec prisma migrate dev
```

### Starta dev-servrar

```bash
# Terminal 1 — backend (port 3001, hot-reload via ts-node-dev)
pnpm dev:backend

# Terminal 2 — frontend (port 5173, HMR)
pnpm dev:frontend
```

Vite proxar automatiskt `/api/*` till `http://localhost:3001`.

### Testläge för bokningar bakåt i tiden

Lägg till följande i `packages/backend/.env` och starta om backend:

```dotenv
NODE_ENV=development
ALLOW_PAST_BOOKINGS=true
```

Ladda om sidan efter ändringen. Bokningsformuläret och bokningsöversikten visar
en testlägesindikator och tillåter nya bokningar före dagens datum, även
återkommande bokningar och flerdagarsbokningar. Bokningarna sparas som vanligt
i den konfigurerade databasen; använd en separat utvecklingsdatabas.

Flaggan är avstängd som standard och ignoreras om `NODE_ENV` inte är exakt
`development`, även i produktion. Backend skickar läget via ett icke-cachat
`GET /api/v1/config`; ingen frontend-miljövariabel eller ombyggnad behövs.
Utan testläge avvisar API:t nya bokningar och flytt till andra historiska datum.
Befintliga ologgade bokningar kan fortfarande redigeras på sitt ursprungliga datum.
Loggade bokningar är skrivskyddade även i testläge.

### Sätta lösenord på en användare (dev)

```bash
cd packages/backend
pnpm exec ts-node src/scripts/set-password.ts user@example.com lösenord123
```

---

## Miljövariabler — referens

### Backend (`packages/backend/.env`)

| Variabel | Obligatorisk | Beskrivning |
|---|---|---|
| `DATABASE_URL` | Ja | PostgreSQL anslutningssträng |
| `SESSION_SECRET` | Ja | Hemlig nyckel för express-session (min 32 tecken) |
| `PORT` | Nej | HTTP-port, default `3001` |
| `NODE_ENV` | Nej | `development` eller `production` |
| `ALLOW_PAST_BOOKINGS` | Nej | `true` tillåter historiska testbokningar endast med `NODE_ENV=development`; default avstängt |
| `FRONTEND_URL` | Produktion: Ja | Publik origin; dev-CORS default `http://localhost:5173` |
| `TRUST_PROXY` | Nej | Default `false`; betrodd proxy-IP/CIDR eller fast hop count |
| `COOKIE_SECURE` | Nej | `true` vid publik HTTPS; default `false` |
| `RUN_MIGRATIONS` | Nej | Container-entrypoint: opt-in startup migrationer, default `false` |
| `GOOGLE_CLIENT_ID` | Nej | Google OAuth — utelämnas för att inaktivera |
| `GOOGLE_CLIENT_SECRET` | Nej | Google OAuth — utelämnas för att inaktivera |
| `GOOGLE_CALLBACK_URL` | Nej | Google OAuth callback, default `/api/v1/auth/google/callback` |
| `OIDC_ISSUER` | OIDC: Ja | HTTPS issuer-URL för discovery, exakt som leverantörens issuer |
| `OIDC_CLIENT_ID` | OIDC: Ja | Registrerad konfidentiell OIDC-klient |
| `OIDC_CLIENT_SECRET` | OIDC: Ja | Klienthemlighet; lagra som secret, aldrig i frontend eller Git |
| `OIDC_REDIRECT_URI` | OIDC: Ja | Absolut HTTPS callback: `<publik-origin>/api/v1/auth/oidc/callback` |
| `OIDC_SCOPES` | Nej | Default `openid email profile`; måste inkludera `openid` och `email` |

### Frontend (`.env.local`; fast API-prefix i produktionsbuild)

| Variabel | Beskrivning |
|---|---|
| `VITE_API_URL` | Backend bas-URL, default `/api/v1`; fast same-origin i produktionsimaget |

Inloggningssidan hämtar `{ local, google, oidc }` från `GET /api/v1/auth/config`
vid runtime. Inga `VITE_*`-flaggor styr auth-leverantörer. Ändra backendens env och
starta om appen för att ändra tillgängliga leverantörer; frontend behöver inte byggas om.

---

## Auth-flöde

1. Användaren fyller i e-post + lösenord på `/login`.
2. Frontend POSTar till `POST /api/v1/auth/login`.
3. Passport.js verifierar mot `User.passwordHash` (bcrypt).
4. Vid godkänd inloggning skapar Express en session (lagras i PostgreSQL via `connect-pg-simple`).
5. Alla efterföljande anrop bär automatiskt session-cookien (`credentials: include`).
6. `GET /api/v1/auth/me` returnerar `200` med inloggad användare eller `{ user: null }` — används av frontend vid sidladdning.
7. `POST /api/v1/auth/logout` förstör den lokala sessionen och rensar sessionscookien.

### OIDC: befintliga användare, ingen auto-provisionering

OIDC finns parallellt med lokal och Google-inloggning. Aktivering kräver alla fyra
värdena `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` och `OIDC_REDIRECT_URI`.
Om samtliga är tomma är OIDC avstängt, även om default `OIDC_SCOPES` är satt.
Delvis kärnkonfiguration stoppar startup. Issuer och redirect URI måste vara HTTPS
utan användarinfo, query eller fragment. `FRONTEND_URL` ska vara appens publika origin.

Exempel för den externa identitetsleverantörens registrerade klient:

```dotenv
OIDC_ISSUER=https://sso.example
OIDC_CLIENT_ID=ghcarpool
OIDC_CLIENT_SECRET=replace_with_idp_client_secret
OIDC_REDIRECT_URI=https://carpool.example/api/v1/auth/oidc/callback
OIDC_SCOPES=openid email profile
```

Använd era riktiga issuer/client-värden och samma publika app-origin som
`FRONTEND_URL`. Klienten använder authorization code flow, `response_mode=query`,
PKCE S256 och `client_secret_basic`. `openid-client` validerar state, nonce,
signatur, issuer, audience och tokenens giltighet; auth-transaktionen lagras
i PostgreSQL-sessionen, gäller i tio minuter och förbrukas vid callback.
Appen hämtar inte identitet från klientens identitetsheaders.

**Länkningspolicy:** ID-tokenets signatur, issuer och subject valideras alltid först.
En första OIDC-inloggning kräver `email` och boolean `email_verified: true` från
kompletta validerade ID-token-claims eller från subject-bunden UserInfo. När en
olänkad identitet saknar e-post eller verifieringsclaim i ID-tokenet hämtar appen
UserInfo med `openid-client.fetchUserInfo` och kräver samma `sub` som i ID-tokenet.
Endast UserInfos e-post/verifiering används tillsammans med redan validerad
issuer+subject; grupper och andra profilfält ändrar inte identitet eller behörighet.
E-postadressen måste matcha en redan befintlig `User.email` exakt. Ingen lokal
användare skapas automatiskt. Explicit `email_verified: false` eller ogiltiga
ID-token-claims kan inte åsidosättas via UserInfo. En komplett verifierad ID-token-
e-post som saknar lokal användare ersätts aldrig med en annan e-post via UserInfo.
Länken sparas i `OidcIdentity` med issuer+subject; samma lokala konto får inte
länkas till en annan subject hos samma issuer via e-post. Senare inloggningar
använder enbart denna stabila identitet, även om e-post ändras eller saknas;
länkade konton kräver inga UserInfo-anrop. Saknad/overifierad e-post, fel subject
eller misslyckad UserInfo för en första länk avvisar inloggningen. Access token
skickas privat från backend till UserInfo över HTTPS i Authorization-headern,
aldrig i URL, frontend, sessionsdata eller loggar.
Kör release-migrationerna, inklusive `20261011000000_add_oidc_identity`, före OIDC-trafik.

Authelias vanliga authorization-code-flöde med `openid email profile` levererar
e-post-claims via UserInfo, inte normalt i ID-tokenet. Appen stöder detta utan
särskild infra-claims-policy; se [Authelias officiella claims-dokumentation](https://www.authelia.com/integration/openid-connect/openid-connect-1.0-claims/index.md).
Ingen Authelia- eller Caddy-konfiguration hör hemma i detta repository.

**Behörigheter:** Adminstatus kommer uteslutande från lokal `User.isAdmin`.
OIDC-grupper och andra provider-claims ger aldrig adminbehörighet. Borttagen lokal
användare får inte längre åtkomst. Googles ursprungliga, separata policy är oförändrad:
Google-strategin kan skapa en lokal användare via e-postbaserad upsert. OIDC-policyn
ovan ändrar inte Google-provisionering.

`GET /api/v1/auth/oidc` startar SSO; callback är
`GET /api/v1/auth/oidc/callback`. Lyckad callback skapar samma Passport-session i
PostgreSQL som lokal inloggning. Misslyckad callback går till `/login?error=oidc`
med ett generiskt fel, utan att visa eller logga tokens/klienthemligheter.
Skyddade direktlänkar sparar pathname, query och fragment i `returnTo`; lokal
och OIDC-inloggning återgår till validerad same-origin sökväg, annars `/home`.
Google-flödet behåller sitt befintliga redirect-beteende.

**Logout är endast lokal:** Appen raderar PostgreSQL-sessionen och sessionscookien,
men loggar inte ut från Authelia eller Google. En central SSO-session kan därför
finnas kvar och nästa SSO-inloggning kan ske utan ny lösenordsfråga. Logga ut hos
identitetsleverantören separat när även den sessionen ska avslutas.

---

## API-översikt

Alla skyddade endpoints kräver en aktiv session (cookie).

### Cache-invalidering (`CatalogVersion`)

Sällan ändrade tabeller (bilar, destinationer, användare, inställningar) har en
versionsrad i tabellen `"CatalogVersion"` (nyckel, version, `updatedAt`), uppdaterad av databastriggers vid
ändring. `GET /api/v1/bookings` returnerar `catalogVersions` (nyckel → version) så att klienten vet
när sin lokala cache är gammal och ska läsas om. Bokningar serialiseras med `destinationName`,
så klienten kan visa rätt namn även om dess destinationscache inte hunnit uppdateras.

| Metod | Sökväg | Auth | Beskrivning |
|---|---|---|---|
| GET | `/health` | — | Hälsokontroll |
| POST | `/api/v1/auth/login` | — | Logga in |
| POST | `/api/v1/auth/logout` | session | Logga ut |
| GET | `/api/v1/auth/me` | — | Profil eller `{ user: null }`, alltid 200 |
| GET | `/api/v1/auth/config` | — | Aktiverade leverantörer, inga secrets |
| GET | `/api/v1/auth/google` | — | Starta Google OAuth (om aktiverat) |
| GET | `/api/v1/auth/oidc` | — | Starta OIDC (om aktiverat) |
| GET | `/api/v1/auth/oidc/callback` | — | Validera OIDC och skapa lokal session |
| GET | `/api/v1/users` | session | Alla användare |
| GET | `/api/v1/cars` | session | Alla bilar |
| GET | `/api/v1/destinations` | session | Alla destinationer |
| GET | `/api/v1/settings` | session | Appinställningar |
| GET | `/api/v1/bookings` | session | Bokningar (datumintervall) |
| POST | `/api/v1/bookings` | session | Skapa/uppdatera bokning |
| DELETE | `/api/v1/bookings/:id` | session | Ta bort bokning |
| GET | `/api/v1/bookings/stream` | session | SSE-stream för bokningsuppdateringar |
| GET | `/api/v1/trips` | session | Senaste 30 dagars resor |
| POST | `/api/v1/trips` | session | Logga ny resa |
| PUT | `/api/v1/trips/:id` | session | Redigera resa |
| DELETE | `/api/v1/trips/:id` | session | Ta bort resa |
| GET | `/api/v1/trips/stream` | session | SSE-stream för reseuppdateringar |
| GET | `/api/v1/admin/*` | session + isAdmin | Admin-endpoints |

---

## Teknisk stack

| Lager | Teknologi |
|---|---|
| Frontend | React 18, Vite 5, Redux Toolkit, TailwindCSS, shadcn/ui, date-fns |
| Backend | Node.js 26, Express 4, TypeScript 5 |
| ORM | Prisma 7 |
| Databas | PostgreSQL 17 |
| Auth | Passport.js (local/Google/OIDC) + openid-client |
| Session | express-session + connect-pg-simple (PostgreSQL) |
| Realtid | SSE (Server-Sent Events) |
| Monorepo | pnpm workspaces |
| Container | Multi-stage Node-image, Express serverar frontend, extern TLS-proxy |

---

## Projektstruktur

```
ghcarpool/
├── Dockerfile                 # Samlat app-image, bygger frontend + backend
├── docker-compose.yml
├── .env.example               # Mall för produktion/compose
├── .env.dev                   # Färdig konfiguration för lokal dev
├── package.json               # pnpm workspace root
├── pnpm-workspace.yaml
├── packages/
│   ├── backend/
│   │   ├── docker-entrypoint.sh   # Opt-in migrate deploy + exec server/kommando
│   │   ├── prisma/
│   │   │   └── schema.prisma
│   │   └── src/
│   │       ├── app.ts             # Express-app + middleware
│   │       ├── server.ts          # HTTP-server entry point
│   │       ├── db/prisma.ts       # PrismaClient singleton
│   │       ├── lib/
│   │       │   ├── passport.ts    # Local + optionell Google/OIDC
│   │       │   ├── oidc.ts        # State/nonce/PKCE och OIDC-tokenvalidering
│   │       │   ├── oidc-config.ts # Validerad runtime-env och redirect
│   │       │   ├── oidc-user.ts   # Befintlig användare, issuer+subject-länk
│   │       │   ├── serializers.ts
│   │       │   ├── session.ts
│   │       │   └── sse.ts
│   │       ├── middleware/
│   │       │   └── auth.ts        # requireAuth + requireAdmin
│   │       ├── routes/
│   │       │   ├── auth.ts        # /auth/login, /logout, /me, /config, /google, /oidc
│   │       │   ├── admin.ts
│   │       │   ├── bookings.ts
│   │       │   ├── general.ts
│   │       │   └── trips.ts
│   │       └── scripts/
│   │           ├── seed.ts        # Seed-data
│   │           └── set-password.ts # Sätt lösenord på befintlig användare
│   └── frontend/
│       └── src/
│           ├── api/               # REST-klient (client.ts, bookings.ts …)
│           ├── db/                # SSE-hooks (use-listen-to-*.ts)
│           ├── pages/
│           ├── components/
│           └── store.ts           # Redux store
```
