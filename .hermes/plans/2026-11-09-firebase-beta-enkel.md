# Enkel Firebase-synkning för begränsad beta

**Status:** Förslag  
**Utgångspunkt:** Firebase är enda skrivande källan för bokningar och resor under
betan. PostgreSQL är en läskopia. Den gamla appen fortsätter att användas.

## Omfattning och säkerhet

- Backend lyssnar på Firebase oberoende av inloggade användare och uppdaterar
  PostgreSQL. Ingen frontend behöver ansluta till den andra datakällan.
- Börja med läsbeta. Aktivera därefter endast skapande av enstaka bokningar i
  nya appen. Övriga skrivningar som påverkar synkade bokningar, serier och resor
  blockeras i nya appens UI och på alla berörda backend-API:er, inklusive
  alternativa ingångar. De utförs tills vidare i gamla appen.
- Nya appens bokningar skrivs direkt till Firebase av backend, inte först till
  PostgreSQL. Validera behörighet, data och tidskollision mot aktuell Firebase-data
  inom skrivtransaktionen. Återanvänd samma boknings-ID vid omförsök; vid osäkert
  svar kontrollera om skrivningen redan lyckats innan den upprepas.
- Bekräfta inte en bokning som sparad förrän Firebase har bekräftat skrivningen.
  Visa att vyn uppdateras när PostgreSQL ännu inte hunnit ikapp. Vid okänt utfall
  eller fel visas detta tydligt; skapa inte en andra bokning i tysthet.
- Innan skrivning från båda apparna aktiveras: verifiera den driftsatta gamla
  versionen, lös eventuella dubbla datum/bil-dokument och säkerställ att båda
  skrivvägarna använder samma transaktionella dokumentidentitet och kollisionskontroll.
  Gamla klienter som kan kringgå detta måste hindras från att skriva. Om det inte
  kan säkerställas förblir nya appen skrivskyddad.
- Säkerställ stabila ID:n och kompatibla referenser för användare, bilar och
  destinationer. Ändringar som inte kan representeras säkert ska blockeras eller
  hanteras uttryckligt, inte tyst hoppas över.

## Import och uppdatering av vyer

- Gör en första inläsning och håll lyssnarna aktiva för alla bokningar, serier
  och resor som betans vyer och beroenden kräver. Omvandla Firebase-data till
  PostgreSQL:s struktur och bevara identiteter och relationer.
- Hantera ändringar och borttagningar, inklusive borttagna deltagare och
  bokningar, inte bara upserts. Använd idempotent import och förhindra att äldre
  inkommande data skriver över nyare data.
- Återanslut och stäm av mot Firebase efter start och avbrott, samt regelbundet.
  Samordna första inläsningen med lyssnaren så att ändringar inte tappas.
  Hantera inkompletta resor eller kopplingar uttryckligt; anta inte att separata
  Firebase-händelser kommer samtidigt.
- Publicera befintliga SSE-uppdateringar efter PostgreSQL-commit och säkerställ
  att klienten hämtar korrekt data efter återanslutning, även för borttagningar.
  Migreringsskriptet kan ge exempel på konvertering men är inte synkningen.

## Fördröjning och drift

- Sikta preliminärt på att 95 % av ändringarna syns i nya appen inom en sekund
  vid normal drift. Det är ett mätmål, inte en garanti; mät från bekräftad
  Firebase-skrivning till PostgreSQL och vidare till uppdaterad vy i en
  representativ miljö. Kontrollera även längre fördröjningar och återhämtning.
- Logga lyssnarstart, avbrott, återanslutning, import- och avstämningsfel samt
  skrivfel med tid, operation och relevanta dokument-/korrelations-ID:n.
  Logga inte autentiseringsuppgifter eller hela personuppgifter/bokningsinnehåll.
- Följ lyssnarens hälsa, misslyckade importer och uppmätt fördröjning; larma vid
  långvarigt fel eller avvikelse. En inaktiv samling är inte i sig ett fel.
  Visa varning när aktuell synkstatus inte kan bekräftas.
- Använd testprojekt eller emulator vid utveckling, serverbaserade rättigheter
  och uttryckligt godkännande av rätt Firebase-projekt i produktion. Synkningen
  ska kunna stängas av; då får nya appen inte fortsätta ta emot bokningar.
  Behåll oberoende säkerhetskopior.

## Genomförande och godkännande

1. Inventera produktionsversionens schema, dokument-ID:n och referenser. Testa
   första inläsning och löpande import i isolerad miljö innan läsbetan aktiveras.
2. Verifiera skapande, ändring och borttagning i gamla appen, uppdatering av nya
   vyn, omstart, avbrott och återanslutning. Mät fördröjningen under normal drift.
3. Aktivera enstaka bokningar från nya appen först när båda skrivvägarna är
   säkra. Testa tidskollisioner, samtidig första bokning för datum/bil, omförsök
   efter osäkert svar och att Firebase-bekräftelsen följs av uppdaterad vy.
4. Vid fel: stoppa nya appens skrivningar, informera användarna och använd gamla
   appen. Undersök loggarna och stäm av PostgreSQL mot Firebase innan betan
   återupptas; påstå inte att en bokning sparats om utfallet är okänt.
