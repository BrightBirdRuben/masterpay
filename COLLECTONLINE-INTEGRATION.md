# CollectOnline-koppeling (voorbereid, nog niet actief)

De branch `feature/collectonline-invoice-intake` bevat de serverkant voor de toekomstige CollectOnline-koppeling. Zonder account, API-sleutel en ingestelde Vercel-variabelen is de API bewust uitgeschakeld. Een POST wordt dan afgewezen en klantgegevens worden niet opgeslagen of doorgestuurd.

## Intakeflow

1. De klant uploadt één factuur en kan later bewijsstukken toevoegen.
2. PDF-tekst wordt in de browser gelezen. Scans en afbeeldingen worden met Tesseract.js lokaal in de browser verwerkt.
3. De klant controleert en corrigeert de velden.
4. De website stuurt pas na de bevestiging een aanvraag naar `/api/intake`.
5. De server maakt of hergebruikt een schuldeiser en debiteur, maakt de factuur aan en voegt de bestanden aan het dossier toe.
6. CollectOnline geeft de dossier- en factuur-ID terug.

De OCR is een hulpmiddel. De klant moet de waarden controleren; herkenning is niet gegarandeerd. De factuurinhoud wordt niet naar een OCR-cloudservice gestuurd. De browser laadt PDF.js, Tesseract.js en de taalbestanden op aanvraag vanaf hun publieke CDN's. De factuur zelf blijft in de browser tot de gebruiker op indienen klikt.

## API-grens

`GET /api/intake` geeft alleen aan of de integratie geconfigureerd is.

`POST /api/intake` verwacht JSON met `creditor`, `debtor`, `invoice` en een base64 `file`. Dit endpoint stuurt niets door zolang `COLLECTONLINE_ENABLED` niet exact `true` is of de noodzakelijke configuratie ontbreekt.

De functie gebruikt de CollectOnline REST-endpoints:

- `GET/POST /api/creditor`
- `GET/POST /api/debtor`
- `POST /api/invoice`
- `POST /api/dossier/{uuid}/attachment`

Het factuur-endpoint in de aangeleverde OpenAPI-documentatie bevat een afwijking: de tekst laat `debtor` óf `dossier` toe, terwijl het schema beide als verplicht markeert. De code gebruikt voorlopig `debtor` en laat `dossier` weg. Dat moet bij de eerste acceptatietest worden bevestigd.

## Vercel-variabelen na aankoop

Configureer als **Environment Variables** in Vercel (niet in GitHub):

- `COLLECTONLINE_ENABLED`: `true` pas nadat de acceptatie-omgeving is goedgekeurd
- `COLLECTONLINE_BASE_URL`: tenant/API-root zonder eindslash
- `COLLECTONLINE_API_KEY`: API-sleutel; nooit in de browser of repository
- `COLLECTONLINE_INVOICE_TYPE_UUID`: factuurtype-ID uit CollectOnline
- `COLLECTONLINE_CREDITOR_DEFAULTS_JSON` (optioneel): JSON met de standaardvelden `interestSettings`, `dossierMeta`, `invoiceMeta` en `useBaseCreditor`

Laat de eerste acceptatietest controleren of de API-sleutel de rol/rechten `incasso` heeft, of `useBaseCreditor: true` de gewenste instellingen erft, welke velden de API verplicht stelt, en hoe de attachment visibility moet worden ingesteld.

## Beperkingen vóór de eerste acceptatietest

- Vercel body-parserlimiet: 4 MB; deze voorbereiding beperkt een document tot 2,5 MB.
- Dit project heeft nog geen eigen klantenlogin, database, bewaartermijn, captcha of rate limiting. Schakel CollectOnline daarom pas live in nadat beveiliging, privacytekst, opslag/verwijdering en misbruikbeperking zijn ingericht.
- Het huidige API-endpoint maakt schuldeiser/debiteur/factuur aan. Het maakt nog geen klantaccount of login voor het CollectOnline-portaal aan. Dat is een afzonderlijke CollectOnline-functie/rechtenvraag.
- De Vercel-configuratie en exacte API-payload moeten in de acceptatie-omgeving worden bevestigd. Zonder die toegang kan een echte CollectOnline-aanvraag niet worden getest.
