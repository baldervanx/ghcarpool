# Plan: överför åtgärder från Firebase-appen till PostgreSQL-appen

## Utgångspunkt och omfattning

Jämförelsen gäller Firebase-grenen `feature/log-checking` till och med
`696cabe` och PostgreSQL-grenen `feature/firebase-to-postgres-migration` vid
`a7d72ff`. Kontrollera aktuell kod på målgrenen igen före genomförandet.
Överför beteenden och skydd, inte Firebase-kod eller emulatorberoenden.

Arbeta i målgrenen med isolerad testdatabas. Starta inte Firebase-synken och
ändra eller deploya inte servern eller produktionsdata utan uttryckligt beslut.
Under Firebase-läsläge är PostgreSQL-appens skrivningar avsiktligt spärrade.

## Pågående arbete 22/12

- Firebase-grenens beroendeuppdatering är committad som `5a01a9e` och publicerad
  på den befintliga previewkanalen. Arbetet nedan finns lokalt på PostgreSQL-grenen
  och är ännu inte committat eller deployat.
- Punkt 1: kronologiskt urval, kontroll av seriemetadata och varning vid annat
  manuellt val är implementerade och testade. Urvalet spärras tills hela
  14-dagarsfönstret är laddat och avstämt efter SSE-anslutning. Ett lokalt
  webbläsarscenario bekräftar urval efter en senare loggad bokning.
  Operations-/MCP-flödets krav på explicit val vid flera bokningar är ännu
  oförändrat och behöver bedömas separat.
- Punkt 2: båda loggningsvägarna avvisar nu ofullständiga eller felaktiga
  flerdagarsserier. Atomiskt skapande, ändring och radering av hela serier i
  bokningseditorn återstår.
- Punkt 3: radering av senaste loggningen och atomisk frigöring av kopplingar
  är implementerad för både vanlig och administrativ väg. Kontrollerad manuell
  återkoppling och bortkoppling återstår.
- Punkt 5: serverns vanliga API kontrollerar nu bokningstider och distans samt
  mätarställning, distans och kostnad för reseinmatning. Bokningsformuläret
  avvisar en tom slutdag före skrivning. Övrig samordning av valideringen
  och formulärens gränsfall återstår.
- Punkt 6: deltagare återställs vid från-/återkoppling och manuella val
  bevaras vid uppdatering av samma bokning. Bokningseditorn behåller
  inmatning vid bokningsuppdateringar och spärrar radering under
  serieladdning. Varningsjämförelse, ytterligare editorskydd och mobil
  layout återstår.
- Punkt 7: bygg-ID, uppdateringsruta och `no-store` för HTML/versionsfil är
  implementerade och testade lokalt. Verifiering genom faktisk proxy och
  webbläsare återstår.
- Ingen punkt är slutligt godkänd ännu: ytterligare webbläsarverifiering
  återstår och punkt 4 har inte påbörjats. Produktionsservern eller dess synk
  har inte startats.

## 1. Korrekt bokningsförslag vid loggning

- [ ] Ta fram ett gemensamt, testbart urval för webbappen: hitta bilens senaste
  loggade bokning inom de senaste 14 dagarna till och med idag. Föreslå sedan
  första ologgade bokningen **efter** denna, sorterat på slutdatum och sluttid.
  Finns ingen loggad bokning i intervallet föreslås den äldsta ologgade.
- [ ] Räkna en flerdagarsbokning en gång, på slutdagen; hantera `24:00` som
  midnatt nästa dag och stoppa ett osäkert urval om nödvändig seriemetadata
  saknas. Kontrollera hur bokningar som ännu inte börjat samma dag ska hanteras
  innan befintligt beteende ändras.
- [ ] Tillämpa urvalet även när loggning öppnas från en specifik bokning.
  Informera tydligt om den valda bokningen inte är den kronologiskt föreslagna.
  Behåll varningen för äldre bokning.
- [ ] Lägg till fall för äldre ologgad före senare loggad, flera ologgade
  därefter, ingen loggad, olika bilar, gränsdagar, samma dag, midnatt,
  flerdagarsserie och navigering från startsidan.

Nuläge: webbappens `pages/register-trip.tsx` väljer äldsta ologgade utan att
beakta senare loggade. `services/trip-service.ts` har separat urvalslogik för
operations-/MCP-flödet; jämka beteenden utan att ändra dess kontrakt oavsiktligt.

## 2. Atomiska serieändringar och skydd för loggkopplingar

- [ ] Ersätt webbappens separata parallella skrivningar/raderingar av
  seriedagar med en serveråtgärd som validerar och sparar hela ändringen
  atomiskt. Undersök återanvändning av befintlig domän- och operationskod;
  befintligt stöd täcker inte nödvändigtvis all serieändring i webbappen.
- [ ] Läs och lås aktuella bokningar och seriemetadata på servern. Bevara
  historiska förekomster och befintliga loggkopplingar; stoppa ändringar som
  skulle skriva över eller ta bort en loggad förekomst.
- [ ] Validera hela flerdagarsserien mot metadata före loggning, inklusive
  saknad första, mellanliggande eller sista dag. Spara resan och samtliga
  kopplingar i samma transaktion. Se över både vanliga rese-API:t och
  operationsvägen.
- [ ] Testa återrullning vid konflikt/fel mitt i serien, samtidiga ändringar,
  loggade respektive ologgade seriedagar, ofullständiga serier och skillnaden
  mellan återkommande och flerdagars bokningar.

Nuläge: `pages/book-trip.tsx` använder flera `bookingsApi.save/delete` och
`Promise.all`. Det vanliga rese-API:t sparar redan resa och funna kopplingar
atomiskt och skyddar mot dubbel loggning, men kontrollerar inte att alla
förväntade flerdagarssegment finns.

## 3. Säker radering och manuell återkoppling av resor

- [ ] Erbjud radering av senaste loggningen med serverkontroll av behörighet
  och att resan fortfarande är bilens senaste. Frigör alla dess kopplade
  bokningar atomiskt och skicka uppdateringar till berörda klienter.
- [ ] Se över både vanliga och administrativa raderingsvägar. De får inte
  lämna referenser till raderade resor eller kringgå vald policy.
- [ ] Lägg till en kontrollerad funktion för att koppla en tidigare loggad
  resa till rätt bokning eller bryta en koppling. Kontrollera aktuell resa,
  bil, bokning, serie och konflikter i samma transaktion; påverka endast avsedd
  återkommande förekomst och inte oavsiktligt hela serien.
- [ ] Testa vanlig och flerdagarskoppling, fel bil, försvunnen resa, ändrad
  koppling, samtidig loggning/radering, otillåten radering och lyckad radering
  av senaste resa.

Nuläge: `Booking.logged` är en sträng utan databasrelation till `Trip`.
Raderingsrutterna i `routes/trips.ts` och `routes/admin.ts` raderar resan utan
att frigöra bokningar eller kontrollera att den är senaste.

## 4. Sparning, återförsök och samtidighet

- [ ] Visa och behåll pågående bokningssparning vid navigering inom appen;
  blockera ett nytt försök medan samma sparning pågår. En avmonterad sida ska
  inte navigera användaren oväntat när svaret kommer.
- [ ] Använd eller anpassa befintliga idempotenta operationskvittens-API:t för
  webbflödets återförsök och osäkra svar. Behåll samma nyckel för samma
  operation och gör det möjligt att kontrollera resultatet efter avbrott.
  Granska först skillnader i funktionalitet och bekräftelsekrav mellan
  operations-API:t och de äldre webb-API:erna.
- [ ] Testa navigering bort/åter, timeout efter lyckad skrivning, återförsök,
  omladdning och samtidiga överlappande försök.

Nuläge: databasen har unik bil/datum-nyckel och vanliga bokningsskrivningar
kontrollerar överlapp under billås. Firebase-appens dokument-ID-skydd ska
därför inte kopieras. Kvittensstödet finns i backend men används inte av
webbappens vanliga boknings- och reseanrop.

## 5. Validering av bokningar och resor

- [ ] Inför konsekvent servervalidering för samtliga webb- och
  operationsvägar: hela minuter inom `00:00`–`24:00`, inga tider efter
  `24:00`, giltigt datumintervall och veckodagar, samt giltig icke-negativ
  heltalsdistans inom PostgreSQL:s heltalsintervall.
- [ ] En flerdagarsbokning får inte ha ett tomt slutsegment vid `00:00`.
  Validera mätarställning, distans och kostnad före skrivning. Anpassa
  tidsväljaren och formulären så att felen förklaras tydligt.
- [ ] Täck gränsvärden, ogiltig direkt API-inmatning och både vanlig och
  flerdagars bokning. Återanvänd domänvalidering där kontrakten tillåter det.

Nuläge: `services/booking-service.ts` har flera av kontrollerna, men
`routes/bookings.ts`, som webbappen använder, har svagare validering.

## 6. Deltagare, varningar och bokningseditor

- [ ] Förvald deltagare ska vara den kopplade bokningens användare. Vid
  frånkoppling eller utan bokning ska inloggad användare vara förvald.
  Återkoppling ska åter välja bokningens deltagare. Bevara medvetna manuella
  val vid vanliga datauppdateringar och behåll befintliga deltagare i
  redigeringsläge.
- [ ] Jämför varningar för missade/föregående ologgade bokningar i båda
  apparna och dokumentera konkreta skillnader. Nya appens föregångarvarning
  filtrerar exempelvis bort en bokning där aktuell användare deltar. Bekräfta
  önskat beteende för varje skillnad innan den ändras.
- [ ] Säkerställ stabil initiering och fullständig laddning av en
  flerdagarsbokning innan redigering kan sparas, utan att senare
  tillståndsuppdateringar skriver över pågående inmatning. Verifiera
  start-/slutdatum och sluttid på smal mobilvy; anpassa layouten efter
  Firebase-appens rättning vid behov.
- [ ] Testa användarval, från-/återkoppling, uppdatering under redigering,
  laddningsfel, saknade seriedagar och mobil layout.

Nuläge: bokningsdeltagare förväljs redan i nya appen och komplett serie hämtas
vid redigering, men uppdatering av bokningsobjektet kan återställa formulärval.

## 7. Appuppdatering och diagnostik

- [ ] Anpassa Firebase-appens automatiska bygg-ID och uppdateringsruta till
  PostgreSQL-appens bygge och server. Kontrollera versionsfil vid öppning,
  återgång till förgrund och periodiskt medan startsidan är aktiv.
- [ ] Visa uppdatering på startsidan och ladda bara om på användarens begäran
  med varning att färdigställa sparningar. Säkerställ att versionsfil och HTML
  inte serveras inaktuella. Äldre klienter behöver först laddas om manuellt.
- [ ] Firebase-previewdiagnostiken och emulatorseedningen ska inte porteras.
  Bedöm separat om motsvarande integritetsbegränsad diagnostik för API,
  databassvar och SSE behövs; adminbehörighet och lagringsfel ska hanteras.
- [ ] Jämför beroendeuppdateringarna separat per gren; kopiera inte låsfilen
  mellan olika projektstrukturer.

## Genomförande och klart-kriterier

Föreslagen ordning: 1–3 före normal skarp användning, därefter 4–6 och 7.
Punkt 2 och 3 kräver serverarbete; samordna deras lås och transaktioner med
punkt 4. Behåll befintliga API-kontrakt eller migrera alla berörda klienter.

Varje punkt är klar först när relevanta enhets- och integrationstester körts
mot isolerade resurser och beteendet verifierats i webbappen. Lägg till
regressionstester för de faktiska användarfallen ovan. Rapportera kvarstående
risker och eventuella beslut som behövs innan någon serverdeploy görs.
