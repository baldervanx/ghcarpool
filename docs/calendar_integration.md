# Kalenderintegration för bilpool-appen

Det finns standarder för kalenderdata och synkronisering, men ingen allmänt etablerad standard för att integrera externa tjänster direkt i kalenderns användargränssnitt.

## Tre nivåer av integration

| Nivå | Standardiserat? | Lösningar |
|---|---|---|
| Läsa och ändra kalenderhändelser | Delvis | CalDAV, Google Calendar API, Microsoft Graph |
| Koppla en händelse till en bilbokning | Kan implementeras med egna referenser | Kalender-ID, händelse-ID och boknings-ID |
| Visa en "Boka bil"-knapp i kalendern | Leverantörsspecifikt | Google Workspace Add-ons, Outlook Add-ins |

## Önskat användarflöde

1. Användaren skapar ett möte i kalendern.
2. Användaren väljer **Boka bil till mötet**.
3. Bilpool-appen öppnas med mötets information.
4. Användaren väljer bil och bekräftar.
5. Bokningen kopplas till kalenderhändelsen.
6. Ändringar av mötestiden synkroniseras med bilbokningen, om det går utan bokningskonflikt.

## Integrationsalternativ

### A. Leverantörsspecifika kalendertillägg

- **Google Calendar:** Google Workspace Add-ons kan ge ett gränssnitt i kalendern och kommunicera med bilpoolens backend.
- **Microsoft Outlook:** Outlook Add-ins kan integreras med Outlook och öppna bilpoolens bokningsflöde.

Fördel: smidigt flöde från kalendern. Nackdel: separata tillägg behöver utvecklas och underhållas.

### B. Vanlig webblänk

En länk kan öppna bokningsflödet med referens till en händelse, exempelvis:

`https://bilpool.example/book?calendarEvent=abc123`

Appen behöver då kunna identifiera rätt kalenderkonto och kalender, hämta händelsen med användarens behörighet och koppla den till bokningen. Det finns ingen generell standard för att lägga in en sådan knapp i alla kalenderklienter.

### C. Web Share Target API

En installerad PWA kan registreras som mottagare av delat innehåll. Det kan ge ett flöde där användaren delar ett möte till bilpool-appen, **om** kalenderklienten erbjuder delning av användbar mötesinformation. Stöd och beteende varierar mellan plattformar.

### D. Välj kalenderhändelse inifrån bilpool-appen

Användaren öppnar bilpool-appen, väljer **Boka bil**, ser kommande kalenderhändelser och väljer ett möte och en bil.

Det kräver kalenderåtkomst, men inget tillägg i kalenderns användargränssnitt. Det är en lämplig första version.

## Rekommenderad arkitektur

### Backend

- Ett gemensamt gränssnitt för kalenderhändelser.
- Adaptrar för Google Calendar API och Microsoft Graph, eventuellt CalDAV senare.
- OAuth-baserad behörighet per användare och leverantör.
- Lagring av kalenderkonto, kalender-ID, leverantörens händelse-ID, boknings-ID och tidsmarginaler.
- Ändringsbevakning och synkronisering, med kontroll av bilens tillgänglighet innan bokningen justeras.
- Tydlig hantering av avbokade möten, konflikter och återkommande händelser.

### Frontend

- Välj möte i bilpool-appen.
- Stöd för direktlänkar till bokningsflödet.
- Senare tunna Google Workspace- och Outlook-tillägg.

## Identifiering med iCalendar UID

Standarden iCalendar (RFC 5545) definierar fältet `UID`, som kan identifiera samma möte mellan kalendersystem. Det kan vara användbart vid exempelvis inbjudningar mellan Outlook och Google Kalender.

`UID` räcker dock inte för att lokalisera eller följa en händelse: appen behöver fortfarande åtkomst till rätt konto och kalender. Återkommande händelser kräver särskild hantering, bland annat av enskilda förekomster.

## Rekommenderad första version

1. Anslut ett Google-konto med OAuth.
2. Visa kommande möten i bilpool-appen.
3. Låt användaren koppla en bilbokning till ett valt möte.
4. Spara referenser och tidsmarginaler.
5. Bevaka kalenderändringar och försök uppdatera bokningen.
6. Meddela användaren om ändringen inte kan genomföras.
7. Lägg till Microsoft Graph och därefter eventuella kalendertillägg.

Börja med enkelriktad synkronisering från kalender till bilpool för att undvika synkroniseringsloopar.

## Referenser

- [iCalendar, RFC 5545](https://www.rfc-editor.org/rfc/rfc5545)
- [CalDAV, RFC 4791](https://www.rfc-editor.org/rfc/rfc4791)
- [Google Calendar API](https://developers.google.com/workspace/calendar/api/guides/overview)
- [Google Calendar push notifications](https://developers.google.com/workspace/calendar/api/guides/push)
- [Microsoft Graph Calendar API](https://learn.microsoft.com/en-us/graph/api/resources/calendar)
